/**
 * 预热调度器（M4）：**发号节奏是硬约束，不是"并发 N 个"的朴素池**。
 *
 * 口径的唯一来源：`docs/design/02-cache-and-data.md` §6.3（第 1649–1683 行）。
 * 下面每条实现决策都标了行号，改代码前先读那一段。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 一、为什么是"发一次 → 排下一次"的链式 setTimeout，而不是 setInterval / Promise.all
 * ─────────────────────────────────────────────────────────────────────────
 * 02 §6.3（第 1656 行）：
 *
 *     全局发号间隔 = 1.1s  ← 硬约束：任何两个出站请求的发起时刻至少间隔 1.1s
 *
 * 这意味着**节奏由"上一次发号时刻"决定，不由"上一次发号完成"决定**。`setInterval`
 * 在事件循环被占住时会一次补发多个回调（节奏塌陷）；`await sleep(interval)` 则把间隔
 * 累计到请求延迟上，在途数一变时间就漂。两者都违反硬约束。所以这里只有一条
 * 「tick 一次 → 用 `setTimeoutFn` 排下一次」的链，`stop()` 清掉定时器就不会留下竞态
 * （派单第 10 条）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 二、concurrency 只限在途，不改发号节奏（05 §7.3 / 02 §6.3 第 1656–1662 行）
 * ─────────────────────────────────────────────────────────────────────────
 * 「突发并发会导致前缀缓存全不命中」是 S5 的实测结论（02:1660）。`warmupConcurrency=4`
 * 的唯一作用是"允许 4 个请求同时在途，网络抖动时流水线不断"，它**不是**吞吐旋钮。
 * 因此 `execute` 的发起时刻只受 `currentIntervalMs` 约束，与在途数无关：把并发从 1
 * 调到 4，N 个任务的总**发号**时间仍是 N × interval，只是网络等待重叠了。
 * 这正是 05 §7.3（第 1469 行）点名最容易写错的地方。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三、stop() 不打断在途（02 §6.3 第 1683 行）
 * ─────────────────────────────────────────────────────────────────────────
 * 「`state=1` 的任务在用户悬停时不打断（doc 01 §8-E6 指出『取消后网关是否仍计费』未知，
 * 中断在途请求会浪费钱）」。`stop()` 只是**不再发新的**，然后等所有在途 settle。
 * 本类**从不调用** `AbortController.abort()`；传入 `execute` 的 signal 只用于让
 * 调用方自己实现超时（02 §6.2 的 `hardTimeoutMs` 那类），不是给调度器取消用的。
 *
 * 本文件属于 `src/core/**`：**不得 import `vscode`**，也不得 import `node:sqlite`。
 */

import type { WarmDbLike, WarmTask } from './queue.ts';
import { complete, leaseBatch, queueStats, renewLease, retryLater, skip } from './queue.ts';

/* ------------------------------------------------------------------ */
/* 一、默认值与常量（逐项标 02 行号）                                   */
/* ------------------------------------------------------------------ */

/** 全局发号间隔默认 1100ms（02:1656 的硬约束）。 */
export const DEFAULT_WARM_INTERVAL_MS = 1100;

/** 在途上限默认 4（02:1657 / S8：「上限不再调高」）。 */
export const DEFAULT_WARM_CONCURRENCY = 4;

/** 单批大小默认 20（02:1668：「一批完成后再取下一批，便于动态调整」）。 */
export const DEFAULT_WARM_BATCH_SIZE = 20;

/** 租约默认 120000ms（02:1710：2 倍余量，重启后孤儿回收延迟不超过 2 分钟）。 */
export const DEFAULT_WARM_LEASE_MS = 120_000;

/** 心跳续租间隔默认 30000ms（02:1698「执行中：每 30s 续租」）。 */
export const DEFAULT_WARM_HEARTBEAT_MS = 30_000;

/**
 * 自适应下限 1100ms、上限 4400ms（02:1673–1677：「发号间隔 ×2（上限 4.4s）」、
 * 「×0.9（下限 1.1s）」）。**上限不是 2.2s**：连续两次触发就是 2.2 → 4.4。
 */
export const MIN_WARM_INTERVAL_MS = 1100;
export const MAX_WARM_INTERVAL_MS = 4400;

/** 连续 3 次 429 触发翻倍并暂停（02:1671）。 */
export const CONSECUTIVE_RATE_LIMIT_THRESHOLD = 3;

/** 触发一次后暂停 10 分钟（02:1671「并暂停预热 10 分钟」）。 */
export const RATE_LIMIT_PAUSE_MS = 600_000;

/**
 * 自适应下调的统计窗口：每 100 个请求统计一次（02:1675「每 100 个请求统计」）。
 * 「429 率 = 0 且 p95 延迟未上升 → ×0.9」——p95 的判定不在本模块（它看不到网关延迟
 * 分布），本模块只保证「窗口内零 429」这半边；p95 由调用方在 `noteSuccess` 之前把关。
 */
export const SUCCESS_WINDOW_FOR_SPEEDUP = 100;

/** 失败退避：起始 2s、上限 60s（02:1670「429 后退避 指数，起始 2s，上限 60s」）。 */
export const RETRY_BACKOFF_BASE_MS = 2000;
export const RETRY_BACKOFF_MAX_MS = 60_000;

/* ------------------------------------------------------------------ */
/* 二、接口                                                             */
/* ------------------------------------------------------------------ */

/** 调度器依赖。全部是可注入的回调，测试里只造假实现，**不打真实网关**（派单第 6 条）。 */
export interface SchedulerDeps {
  /** 真正发一次解释请求；resolve 表示成功。signal 用于调用方自己的超时，调度器不 abort。 */
  execute: (task: WarmTask, signal: AbortSignal) => Promise<void>;
  /** 该 `content_key` 是否已在缓存里（幂等前提，02 §6.4 第 1714 行）。 */
  isCached: (task: WarmTask) => boolean;
  /** 入队时的 `prompt_version` 是否仍等于当前版本；不等则 skip（02:1716）。 */
  isPromptVersionCurrent: (task: WarmTask) => boolean;
  /** 成本护栏：是否允许再发一次。false → `pause('budget')`，不再发新请求。 */
  canSpend: () => boolean;
  /** 时钟（可注入，便于测试）。默认 `Date.now`。 */
  now?: () => number;
  /** 定时器（可注入）。默认全局 `setTimeout`。 */
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (h: unknown) => void;
  /** 可观测回调（状态栏 / 日志 / 测试断言用）。 */
  onEvent?: (e: WarmEvent) => void;
}

/** 调度事件。字段名与派单一致，`at` 一律是毫秒时间戳。 */
export type WarmEvent =
  | { type: 'tick'; at: number }
  | { type: 'sent'; task: WarmTask; at: number }
  | { type: 'skipped'; task: WarmTask; reason: string; at: number }
  | { type: 'failed'; task: WarmTask; err: unknown; at: number }
  | { type: 'paused'; reason: PauseReason; at: number }
  | { type: 'resumed'; at: number }
  | { type: 'progress'; stats: WarmProgress; at: number };

/** 暂停原因。`'user'` 来自命令面板；其余由调度器自己判定。 */
export type PauseReason = 'user' | 'rate-limited' | 'budget' | 'offline';

/** 进度（状态栏「预热: 1,234 / 4,966 (25%)」）。 */
export interface WarmProgress {
  done: number;
  total: number;
  /** 0–100 的整数（四舍五入）；`total` 为 0 时取 0。 */
  percent: number;
}

/** 调度器选项（派单给定的 5 项，构造时给部分覆盖）。 */
export interface SchedulerOptions {
  /** 全局发号间隔，默认 1100ms（02:1656）。 */
  intervalMs: number;
  /** 在途上限，默认 4；只限在途，不改发号节奏（02:1657）。 */
  concurrency: number;
  /** 单批大小，默认 20（02:1668）。 */
  batchSize: number;
  /** 租约时长，默认 120000ms（02:1710）。 */
  leaseMs: number;
  /** 心跳间隔，默认 30000ms（02:1698）。 */
  heartbeatMs: number;
}

/** `stats` 的返回形状（派单给定）。 */
export interface SchedulerStats extends WarmProgress {
  sent: number;
  failed: number;
}

/* ------------------------------------------------------------------ */
/* 三、调度器                                                           */
/* ------------------------------------------------------------------ */

/**
 * 一条"已租出、尚未发号"的任务 + 它所属的 AbortController。
 * signal 交给 `execute` 用；调度器自己不 abort（见文件头第三节）。
 */
interface InFlight {
  task: WarmTask;
  controller: AbortController;
}

export class WarmScheduler {
  private readonly db: WarmDbLike;
  private readonly deps: SchedulerDeps;
  private readonly opts: SchedulerOptions;
  private readonly now: () => number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (h: unknown) => void;

  /** 当前发号间隔。429 自适应会改它（02:1671 / 1675）。 */
  private intervalMs: number;

  private running = false;
  private paused = false;
  private pauseReason: PauseReason | null = null;
  /** 限速暂停的自动恢复时刻；`'user'` / `'budget'` 暂停时为 null（只能手动 resume）。 */
  private pausedUntil: number | null = null;

  /** 上一次 `execute` 的**发起时刻**（毫秒）。硬约束以它为准，不以完成为准。 */
  private lastSendAt: number | null = null;

  /** 链式定时器的句柄；null 表示当前没有排着的 tick。 */
  private tickTimer: unknown = null;
  private heartbeatTimer: unknown = null;

  /** 已租出、等待发号的任务（先进先出，顺序由 `leaseBatch` 按 priority, id 排好）。 */
  private readonly pending: WarmTask[] = [];

  /** 在途请求。key 是 `warm_queue.id`。 */
  private readonly inFlight = new Map<number, InFlight>();

  /** 已发号次数 / 失败次数（累计，不随批次重置）。 */
  private sentCount = 0;
  private failedCount = 0;

  /** 连续 429 次数（成功一次清零，02:1671「连续 3 次」）。 */
  private consecutiveRateLimits = 0;
  /** 上次 429 之后的成功数，用于「每 100 个请求」的窗口（02:1675）。 */
  private successesSinceRateLimit = 0;

  /** 交互请求要抢占的发号槽数（02:1683：只抢槽位，不打断在途）。 */
  private interactivePending = 0;

  /** `stop()` 的等待者：等所有在途 settle 后 resolve。 */
  private readonly stopWaiters: Array<() => void> = [];
  /** 已经在等 `stop()`，用来区分"还没开始"与"已经开始且已停止"。 */
  private stopRequested = false;

  constructor(db: WarmDbLike, deps: SchedulerDeps, opts: Partial<SchedulerOptions> = {}) {
    this.db = db;
    this.deps = deps;
    this.opts = {
      intervalMs: opts.intervalMs ?? DEFAULT_WARM_INTERVAL_MS,
      concurrency: opts.concurrency ?? DEFAULT_WARM_CONCURRENCY,
      batchSize: opts.batchSize ?? DEFAULT_WARM_BATCH_SIZE,
      leaseMs: opts.leaseMs ?? DEFAULT_WARM_LEASE_MS,
      heartbeatMs: opts.heartbeatMs ?? DEFAULT_WARM_HEARTBEAT_MS,
    };
    // 在途上限 0 会让调度器永远不发请求（静默空转），在构造期就拒绝。
    if (!Number.isInteger(this.opts.concurrency) || this.opts.concurrency < 1) {
      throw new RangeError(`concurrency 必须是 >= 1 的整数，实际是 ${this.opts.concurrency}`);
    }
    // 发号间隔 <= 0 会退化成忙循环，属于编程错误而不是用户配置。
    if (!(this.opts.intervalMs > 0)) {
      throw new RangeError(`intervalMs 必须 > 0，实际是 ${this.opts.intervalMs}`);
    }
    if (!Number.isInteger(this.opts.batchSize) || this.opts.batchSize < 1) {
      throw new RangeError(`batchSize 必须是 >= 1 的整数，实际是 ${this.opts.batchSize}`);
    }
    this.intervalMs = this.opts.intervalMs;
    this.now = deps.now ?? Date.now;
    this.setTimeoutFn =
      deps.setTimeoutFn ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
    this.clearTimeoutFn =
      deps.clearTimeoutFn ?? ((h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /* ------------------------------ 生命周期 ------------------------------ */

  /**
   * 启动。立即 tick 一次（首发的时刻不受间隔约束——约束是"任意**两**次之间"），
   * 之后靠链式定时器维持节奏。
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;
    this.paused = false;
    this.pauseReason = null;
    this.pausedUntil = null;
    this.tick();
  }

  /**
   * 优雅停止：**不打断在途请求，只是不再发新的**（02:1683 / 派单第 8 条）。
   *
   * 等所有在途 settle 才 resolve。这里**不 abort**：理由见文件头第三节——
   * "取消后网关是否仍计费未知，中断在途请求会浪费钱"。
   */
  async stop(): Promise<void> {
    this.stopRequested = true;
    this.running = false;
    this.clearTimer('tick');
    // 心跳**不停**：已经发出去的在途请求仍要续租，否则 120s 后租约过期，另一个窗口
    // 会把它们当成孤儿回收并重发——正是 02:1708 要避免的重复计费。在途清零时
    // `finally` 里的 `stopHeartbeatIfIdle` 会收掉心跳。
    this.stopHeartbeatIfIdle();
    if (this.inFlight.size === 0 && this.stopWaiters.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.stopWaiters.push(resolve);
      // 没有在途（只有已租未发的 pending）时不会再有任何 settle 事件来唤醒，直接收尾。
      if (this.inFlight.size === 0) this.flushStopWaiters();
    });
  }

  /**
   * 暂停（用户点「暂停预热」或成本护栏触发）。暂停时链式定时器被清掉，`resume()` 重新排。
   *
   * `atMs` 只给内部自适应用（让"暂停到 atMs + 10 分钟"与触发它的那个时间戳同源）；
   * 外部调用不传，取 `now()`。
   */
  pause(reason: PauseReason, atMs: number = this.now()): void {
    if (this.paused) return;
    this.paused = true;
    this.pauseReason = reason;
    // 限速暂停有明确时长（02:1671 的 10 分钟），到点自动恢复；其余只能手动 resume。
    this.pausedUntil = reason === 'rate-limited' ? atMs + RATE_LIMIT_PAUSE_MS : null;
    this.clearTimer('tick');
    this.emit({ type: 'paused', reason, at: atMs });
    // 心跳不能停：已租出的任务在暂停期间仍归本实例，租约过期会被另一个窗口回收
    // （02:1708 的重复计费）。只在真有租约时排心跳。
    this.ensureHeartbeat();
    if (this.pausedUntil !== null) {
      const delay = Math.max(0, this.pausedUntil - atMs);
      this.tickTimer = this.setTimeoutFn(() => {
        this.tickTimer = null;
        this.resumeInternal();
      }, delay);
    }
  }

  /** 恢复。立即重新排一次 tick（若距上次发号已超过一个间隔，会马上发）。 */
  resume(): void {
    this.resumeInternal();
  }

  private resumeInternal(): void {
    if (!this.paused) return;
    this.paused = false;
    this.pauseReason = null;
    this.pausedUntil = null;
    this.clearTimer('tick');
    this.emit({ type: 'resumed', at: this.now() });
    if (this.running) this.scheduleNext(this.now());
  }

  /* ------------------------------ 自适应 ------------------------------ */

  /**
   * 记录一次 429（02:1671 / 1675）。
   *
   * 连续 3 次 → 发号间隔翻倍（上限 4400ms）并暂停 10 分钟。**不降并发**：
   * 02:1671 原文「自适应保护（不是降并发——并发不是问题根源）」。
   *
   * 调用时机：`execute` 的 reject 若带 `kind === 'rate-limit'` 或 `status === 429`，
   * 调度器自己会调这里；错误不是这两个形状时，调用方显式调。**不要两边都调**，
   * 否则一次 429 会被记成两次，"连续 3 次"提前触发。
   */
  noteRateLimited(atMs: number): void {
    this.consecutiveRateLimits += 1;
    this.successesSinceRateLimit = 0;
    if (this.consecutiveRateLimits >= CONSECUTIVE_RATE_LIMIT_THRESHOLD) {
      this.consecutiveRateLimits = 0; // 触发后重新计数，避免暂停结束后立刻再翻倍
      this.intervalMs = Math.min(MAX_WARM_INTERVAL_MS, this.intervalMs * 2);
      // 传 atMs：暂停窗口与事件时间戳同源，不依赖 `now()` 与调用方时钟一致。
      this.pause('rate-limited', atMs);
    }
  }

  /**
   * 记录一次成功，用于自适应下调（02:1675「每 100 个请求…429 率 = 0…×0.9（下限 1.1s）」）。
   *
   * 窗口满 100 且其间零 429 → 间隔 ×0.9，但不低于 1100ms。p95 未上升这半边由调用方
   * 判定（本模块看不到延迟分布）。
   */
  noteSuccess(atMs: number): void {
    void atMs; // 时间戳只进事件，这里没有要记的时间
    this.consecutiveRateLimits = 0;
    this.successesSinceRateLimit += 1;
    if (this.successesSinceRateLimit >= SUCCESS_WINDOW_FOR_SPEEDUP) {
      this.successesSinceRateLimit = 0;
      this.intervalMs = Math.max(MIN_WARM_INTERVAL_MS, this.intervalMs * 0.9);
    }
  }

  /** 当前发号间隔（诊断 / 测试断言用）。 */
  get currentIntervalMs(): number {
    return this.intervalMs;
  }

  /** 统计。`done` / `total` 从库里读——跨窗口、跨重启都准确；已归档的 `state=3` 不进分母。 */
  get stats(): SchedulerStats {
    const s = queueStats(this.db);
    return {
      done: s.done,
      total: s.total,
      percent: percentOf(s.done, s.total),
      sent: this.sentCount,
      failed: this.failedCount,
    };
  }

  /**
   * 交互请求抢占下一个发号槽（02:1683）。
   *
   * 语义是"**下一个槽位让给交互请求**"：调度器在下一个 tick 不发送预热任务，
   * 把这一整个 interval 空出来（交互请求由别的路径发出，但它同样占全局发号额度）。
   * 预热任务**不丢**，只是顺延一个 interval。在途请求不受影响——这正是
   * "抢占发生在发号槽，不在在途"（02:1683）的含义。
   */
  requestInteractiveSlot(): void {
    this.interactivePending += 1;
  }

  /* ------------------------------ 主循环 ------------------------------ */

  /** 一次 tick：检查暂停 / 抢槽 / 在途上限 → 取一个任务 → 发号；末尾排下一次。 */
  private tick(): void {
    if (!this.running) return;
    const at = this.now();
    this.emit({ type: 'tick', at });

    if (this.paused) return;

    // 防御：即使定时器被外部提前触发，也绝不破"两次发号间隔 >= interval"的硬约束。
    if (this.lastSendAt !== null && at - this.lastSendAt < this.intervalMs) {
      this.armTick(this.lastSendAt + this.intervalMs - at);
      return;
    }

    // 交互请求抢占：本槽让出，预热顺延一个 interval（02:1683）。
    if (this.interactivePending > 0) {
      this.interactivePending -= 1;
      this.scheduleNext(at);
      return;
    }

    // 在途上限只拦"发号"，不拦"完成"（02:1657）。到上限就等下一个槽。
    if (this.inFlight.size >= this.opts.concurrency) {
      this.scheduleNext(at);
      return;
    }

    // 成本护栏：`canSpend()` 为假 → pause('budget')，不再发新请求，恢复靠 resume()（派单第 6 条）。
    // 放在取任务之前：取任务会 lease 一片行，被护栏拦下的任务不该先占用租约。
    if (!this.deps.canSpend()) {
      this.pause('budget', at);
      return;
    }

    const task = this.acquireTask(at);
    if (task === null) {
      // 当前没有可发的任务。**不在这里停止**：`warm_queue` 是长期队列，用户打开文件、
      // 光标停留都会随时入队（02 §6.2）。排下一个 tick 继续等即可；只有显式 `stop()`
      // 才结束调度。空转成本 = 每 interval 一次 `leaseBatch`（上百微秒，02 §1.8 实测
      // 4.3µs/op 的取任务 SQL），可忽略。
      this.scheduleNext(at);
      return;
    }

    this.send(task, at);
    this.scheduleNext(at);
  }

  /** 排下一次 tick：始终 `at + interval`，因此 tick 间隔天然 >= 发号间隔。 */
  private scheduleNext(at: number): void {
    if (!this.running) return;
    // `at` 只用于"从此刻起再等一个间隔"；真正的间隔闸在 `tick` 里用 `lastSendAt` 兜底，
    // 所以定时器早触发（假时钟）也不会破约束。
    this.armTick(Math.max(0, at + this.intervalMs - this.now()));
  }

  private armTick(delayMs: number): void {
    this.clearTimer('tick');
    this.tickTimer = this.setTimeoutFn(() => {
      this.tickTimer = null;
      this.tick();
    }, Math.max(0, delayMs));
  }

  /**
   * 取一个可发号的任务：先清空本地 pending，必要时再租一批。
   *
   * 出队时的两道校验（都发生在**发号之前**，不消耗发号槽）：
   * 1. `prompt_version` 不等 → `skip('prompt-version-mismatch')`（02:1716）。
   *    理由：预热队列跨一次插件升级存在时，用旧版本号生成的内容会写进一个
   *    **永远不会被读到**的 key，白烧一次请求。
   * 2. `isCached` 为真 → `skip('already-cached')`（02:1714 的任务幂等性）。
   */
  private acquireTask(at: number): WarmTask | null {
    for (;;) {
      while (this.pending.length > 0) {
        const task = this.pending[0] as WarmTask;
        this.pending.shift();
        if (!this.deps.isPromptVersionCurrent(task)) {
          this.markSkipped(task, 'prompt-version-mismatch', at);
          continue;
        }
        if (this.deps.isCached(task)) {
          this.markSkipped(task, 'already-cached', at);
          continue;
        }
        return task;
      }

      const batch = leaseBatch(this.db, this.opts.batchSize, this.opts.leaseMs, at);
      if (batch.length === 0) return null;
      this.pending.push(...batch);
    }
  }

  /** 跳过一条（`state=4`）并发事件。 */
  private markSkipped(task: WarmTask, reason: string, at: number): void {
    skip(this.db, [task.id], reason, at);
    this.emit({ type: 'skipped', task, reason, at });
    this.emitProgress(at);
  }

  /**
   * 发号。**先记 `lastSendAt` 再调 `execute`**：`execute` 的同步段也可能耗时
   * （比如内部先查了缓存），间隔必须以"发起时刻"为锚，不能以"发起完之后"为锚。
   */
  private send(task: WarmTask, at: number): void {
    this.lastSendAt = at;
    this.sentCount += 1;
    const controller = new AbortController();
    this.inFlight.set(task.id, { task, controller });
    this.ensureHeartbeat();
    this.emit({ type: 'sent', task, at });

    const promise = startExecute(this.deps.execute, task, controller.signal)
      .then(
        () => this.onSuccess(task),
        (err: unknown) => this.onFailure(task, err),
      )
      .catch((err: unknown) => {
        // onSuccess / onFailure 自己的 DB 写入失败不能被吞掉，也不能让调度器停摆。
        // 记成一次失败事件，队列行留在 state=1，等租约回收（02:1704）——比崩溃安全。
        this.failedCount += 1;
        this.emit({ type: 'failed', task, err, at: this.now() });
      })
      .finally(() => {
        this.inFlight.delete(task.id);
        this.stopHeartbeatIfIdle();
        this.emitProgress(this.now());
        // 若 `stop()` 正在等，且这是最后一个在途任务，唤醒它（02:1683 的"不打断在途"到此完成）。
        if (this.inFlight.size === 0 && this.stopRequested) this.flushStopWaiters();
        // 完成事件本身不改发号节奏：下一次 tick 仍由链式定时器触发，且 tick 内的
        // `lastSendAt` 防御保证两次发号间隔不小于 interval。这里不补发，避免"完成得早就
        // 多发一个"的节奏塌陷（02:1656）。
        this.maybePrefetchBatch();
      });

    // 无引用持有，但 Promise 链已挂好；显式 void 防止将来接线人被"未使用"警告误导。
    void promise;
  }

  private onSuccess(task: WarmTask): void {
    const at = this.now();
    // 02:1700「完成：UPDATE state=2, 写入 layer_contents（同一事务）」——内容写入由
    // `execute` 的实现方在同一事务里做，这里只收尾队列行。调度器看不到那个事务，
    // 因此两处必须由调用方保证原子性（见 `complete` 的注释）。
    complete(this.db, [task.id], at);
    this.noteSuccess(at);
    this.emitProgress(at);
  }

  private onFailure(task: WarmTask, err: unknown): void {
    const at = this.now();
    this.failedCount += 1;
    // 429 的形状判定：优先看 GatewayError 的 kind，其次看 HTTP status。两者都没有时
    // 由调用方显式 `noteRateLimited`（见该方法注释，不要两边都调）。
    if (isRateLimitError(err)) this.noteRateLimited(at);

    // 指数退避：attempts 越大等得越久，上限 60s（02:1670）。
    const backoffMs = Math.min(RETRY_BACKOFF_MAX_MS, RETRY_BACKOFF_BASE_MS * 2 ** task.attempts);
    retryLater(this.db, task.id, backoffMs, at);
    this.emit({ type: 'failed', task, err, at });
    this.emitProgress(at);
  }

  /* ------------------------------ 心跳 ------------------------------ */

  /** 有租约（在途或已租未发）时排心跳；已有则不重复排。 */
  private ensureHeartbeat(): void {
    if (this.heartbeatTimer !== null) return;
    if (this.inFlight.size === 0 && this.pending.length === 0) return;
    this.heartbeatTimer = this.setTimeoutFn(() => {
      this.heartbeatTimer = null;
      this.heartbeat();
    }, this.opts.heartbeatMs);
  }

  /**
   * 心跳：续租本实例持有的全部 lease（02:1698「每 30s 续租」）。
   *
   * 除在途之外也续 pending：它们同样是 `state=1`，租约过期会被别的窗口回收
   * （02:1708 的重复计费）。批量 20 个按 1.1s 要 22s，正常不会过期；但 429 自适应
   * 把间隔翻倍到 4.4s 后是 88s，接近 120s 的租约，不能只靠"运气"。
   */
  private heartbeat(): void {
    const ids = [
      // pending 只在 `running` 时续租：`stop()` 之后它们应自然过期、被别人回收（02:1704
      // 的第 4 步「VS Code 关闭：state=1 的行留下 lease_until」）。
      ...(this.running ? this.pending.map((t) => t.id) : []),
      ...this.inFlight.keys(),
    ];
    if (ids.length > 0) {
      renewLease(this.db, ids, this.opts.leaseMs, this.now());
      this.ensureHeartbeat();
    }
  }

  private stopHeartbeatIfIdle(): void {
    const stillLeased = this.inFlight.size > 0 || (this.running && this.pending.length > 0);
    if (!stillLeased) this.clearTimer('heartbeat');
  }

  /* ------------------------------ 收尾 ------------------------------ */

  /**
   * 一次在途完成、本地 `pending` 已空时，提前补租一批。
   *
   * 目的只是"别让下一个 interval 空转"：批量 20 个按 1.1s 要 22s，租约 120s 够用，
   * 但**补租不改变发号节奏**——它只是在 tick 之前把下一批任务放进内存队列。
   * 连续失败或外部删除导致的空批不在此循环，交回 tick（每 interval 一次）。
   */
  private maybePrefetchBatch(): void {
    if (!this.running || this.paused) return;
    if (this.inFlight.size >= this.opts.concurrency) return;
    if (this.pending.length > 0) return;
    const batch = leaseBatch(this.db, this.opts.batchSize, this.opts.leaseMs, this.now());
    if (batch.length > 0) {
      this.pending.push(...batch);
      this.ensureHeartbeat();
    }
  }

  private flushStopWaiters(): void {
    while (this.stopWaiters.length > 0) {
      const resolve = this.stopWaiters.shift() as () => void;
      resolve();
    }
  }

  /* ------------------------------ 工具 ------------------------------ */

  private clearTimer(which: 'tick' | 'heartbeat'): void {
    if (which === 'tick') {
      if (this.tickTimer !== null) {
        this.clearTimeoutFn(this.tickTimer);
        this.tickTimer = null;
      }
      return;
    }
    if (this.heartbeatTimer !== null) {
      this.clearTimeoutFn(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private emit(event: WarmEvent): void {
    this.deps.onEvent?.(event);
  }

  /** 进度事件（状态栏用）。每次终态变化发一次，不按 tick 刷屏。 */
  private emitProgress(at: number): void {
    const s = queueStats(this.db);
    this.emit({
      type: 'progress',
      stats: { done: s.done, total: s.total, percent: percentOf(s.done, s.total) },
      at,
    });
  }
}

/** `done / total` → 0–100 的整数百分比。 */
function percentOf(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((done / total) * 100);
}

/**
 * 调 `execute` 并**把同步 throw 归一成 rejected promise**。
 *
 * 不归一的话，一个在调网关之前就抛（例如配置非法直接 `throw`）的实现会让异常从
 * `setTimeout` 回调里冒出去，变成 uncaught exception，并且**链式定时器已经排好但
 * 这一条任务永远停在 `state=1`**。归一之后它走 `onFailure` → `retryLater`，
 * 与异步失败完全同路径。
 */
function startExecute(
  execute: SchedulerDeps['execute'],
  task: WarmTask,
  signal: AbortSignal,
): Promise<void> {
  try {
    return Promise.resolve(execute(task, signal));
  } catch (err) {
    return Promise.reject(err);
  }
}

/**
 * 判断一个错误是不是 429。
 *
 * 只看两个稳定信号：`GatewayError.kind === 'rate-limit'` 与 HTTP `status === 429`。
 * 不 import `llm/errors.ts` 的 `GatewayError`：`src/core/warm` 不该依赖具体网关实现的
 * 类，否则测试里造假错误也必须 new 那个类。结构化判定同样能覆盖它。
 */
function isRateLimitError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const candidate = err as { kind?: unknown; status?: unknown };
  return candidate.kind === 'rate-limit' || candidate.status === 429;
}
