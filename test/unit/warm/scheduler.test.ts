/**
 * `src/core/warm/scheduler.ts` 的单元测试（M4）。
 *
 * **这一组用假时钟 + 假 DB 实现**（派单要求：scheduler 用假实现测调度逻辑）。
 * 理由：调度器要证明的是"发号时刻的间隔"与"并发只改在途、不改节奏"，
 * 真实时间会让这两条断言变成不稳定测试。假时钟把"时间"变成可精确推进的整数。
 *
 * 假 DB 记录每一次 SQL 调用与参数，让"是否真的调了 skip / complete / renewLease"
 * 这类行为可以在不断言 SQL 文本的前提下验证（SQL 的正确性归 `queue.test.ts`）。
 *
 * 设计依据：
 * - `docs/design/02-cache-and-data.md` §6.3（第 1649–1683 行）：发号间隔、并发、抢占、429
 * - §6.4（第 1685–1724 行）：租约 / 心跳 / 幂等 / prompt_version 校验
 * - `docs/design/05-engineering.md` §7.3（第 1469 行）：并发不改变总时长
 *
 * **绝对不打真实网关**：`execute` 全是本地假实现（派单第 6 条）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONSECUTIVE_RATE_LIMIT_THRESHOLD,
  DEFAULT_WARM_CONCURRENCY,
  DEFAULT_WARM_INTERVAL_MS,
  MAX_WARM_INTERVAL_MS,
  MIN_WARM_INTERVAL_MS,
  RATE_LIMIT_PAUSE_MS,
  WarmScheduler,
} from '../../../src/core/warm/scheduler.ts';
import type { SchedulerDeps, WarmEvent } from '../../../src/core/warm/scheduler.ts';
import type { WarmDbLike, WarmTask } from '../../../src/core/warm/queue.ts';

/* ================================================================== */
/* 夹具：假时钟 + 假 DB                                                */
/* ================================================================== */

/**
 * 假时钟：`now()` 返回当前虚拟毫秒；`setTimeout` 只登记回调，不真的等待。
 *
 * `advance(ms)` 按到期时间顺序触发回调（同一时刻按登记顺序）。回调里再登记新定时器
 * 时，本轮循环会继续看它是否也在推进窗口内——这正是链式 setTimeout 的行为。
 *
 * **每一步之后都让出一次微任务队列**（`await Promise.resolve()` 若干次）：调度器的
 * `execute` 成功后要在 `.then` / `.finally` 里清在途、排下一批。真实运行时这些微任务
 * 在"时间推进"之间自然发生；假时钟必须显式模拟，否则会看到"在途永不减少"的假象。
 * 让出次数取 4：一次成功要穿过 `then → finally` 两层 + `execute` 自己的 `await`。
 */
class FakeClock {
  private current = 0;
  private nextHandle = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  private readonly canceled = new Set<number>();

  readonly now = (): number => this.current;

  readonly setTimeoutFn = (fn: () => void, ms: number): number => {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.timers.set(handle, { at: this.current + Math.max(0, ms), fn });
    return handle;
  };

  readonly clearTimeoutFn = (handle: unknown): void => {
    const id = typeof handle === 'number' ? handle : -1;
    this.timers.delete(id);
    this.canceled.add(id);
  };

  /** 推进虚拟时间 `ms`，按到期顺序触发所有回调，每步之间冲刷微任务。 */
  async advance(ms: number): Promise<void> {
    const target = this.current + ms;
    for (;;) {
      let nextHandle: number | null = null;
      let nextAt = Number.POSITIVE_INFINITY;
      for (const [handle, timer] of this.timers) {
        if (timer.at < nextAt || (timer.at === nextAt && (nextHandle === null || handle < nextHandle))) {
          nextAt = timer.at;
          nextHandle = handle;
        }
      }
      if (nextHandle === null || nextAt > target) break;
      const timer = this.timers.get(nextHandle);
      this.timers.delete(nextHandle);
      this.current = nextAt;
      timer?.fn();
      await flush();
    }
    this.current = target;
    await flush();
  }

  /** 当前登记的定时器数量（用于断言 stop() 后没有残留）。 */
  get pendingTimers(): number {
    return this.timers.size;
  }
}

/** 让出微任务队列（假时钟推进之后必须调，见 `FakeClock.advance` 的说明）。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
}

/** 一条被记录的 SQL 调用。 */
interface SqlCall {
  /** 归一化后的 SQL 前缀（空白压成单空格），用于匹配"调了哪条语句"。 */
  sql: string;
  params: unknown[];
}

/**
 * 假 DB：不执行 SQL，只记录；`leaseQueue` 按顺序吐出预设的**库行**。
 *
 * `leaseBatch` 走的是真实的 `queue.ts` 实现，所以 `all()` 必须返回与 `node:sqlite`
 * 同形的行（snake_case 列名、BLOB 列是 `Uint8Array`）。这样调度器测试既用真 SQL 逻辑、
 * 又不碰真库——`rawRow()` 负责把 `WarmTask` 转回行形状。
 */
class FakeDb implements WarmDbLike {
  readonly calls: SqlCall[] = [];
  /** 待被 `leaseBatch` 取走的**库行**（每次取 `limit` 个，取空后返回 []）。 */
  readonly leaseQueue: Array<Array<Record<string, unknown>>> = [];
  /** `queueStats` 的返回值来源。 */
  stats = { pending: 0, leased: 0, done: 0, total: 0, skipped: 0 };

  exec(sql: string): void {
    this.calls.push({ sql: normalize(sql), params: [] });
  }

  prepare(sql: string): {
    run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  } {
    const normalized = normalize(sql);
    const record = (params: unknown[]): void => {
      this.calls.push({ sql: normalized, params });
    };
    return {
      run: (...params: unknown[]) => {
        record(params);
        return { changes: 1, lastInsertRowid: 1 };
      },
      get: (...params: unknown[]) => {
        record(params);
        return undefined;
      },
      all: (...params: unknown[]) => {
        record(params);
        if (normalized.startsWith('UPDATE warm_queue')) {
          // leaseBatch 的形状：取走下一组预设的库行
          return this.leaseQueue.shift() ?? [];
        }
        if (normalized.startsWith('SELECT state AS state')) {
          return [
            { state: 0, n: this.stats.pending },
            { state: 1, n: this.stats.leased },
            { state: 2, n: this.stats.done },
            { state: 4, n: this.stats.skipped },
          ];
        }
        return [];
      },
    };
  }
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

/** 造一个任务。 */
function task(id: number, overrides: Partial<WarmTask> = {}): WarmTask {
  return {
    id,
    contentKey: id.toString(16).padStart(32, '0'),
    symbolUid: (id + 0x1000).toString(16).padStart(32, '0'),
    layer: 'L0',
    priority: 80,
    promptVersion: 2,
    glossaryVersion: null,
    state: 0,
    leaseUntil: 0,
    nextAttemptAt: 0,
    attempts: 0,
    note: null,
    ...overrides,
  };
}

/** `WarmTask` → 与 `node:sqlite` 同形的库行（`05 §1.8` 的列名）。 */
function rawRow(t: WarmTask): Record<string, unknown> {
  return {
    id: t.id,
    content_key: Uint8Array.from(Buffer.from(t.contentKey, 'hex')),
    symbol_uid: Uint8Array.from(Buffer.from(t.symbolUid, 'hex')),
    layer: t.layer === 'L0' ? 0 : 1,
    prompt_version: t.promptVersion,
    priority: t.priority,
    state: 1, // leaseBatch 之后必然是 leased
    attempts: t.attempts,
    lease_until: null,
    next_attempt_at: t.nextAttemptAt,
    last_error: t.note,
  };
}

/** 把一组任务转成库行，方便推入 `leaseQueue`。 */
function rows(...tasks: WarmTask[]): Array<Record<string, unknown>> {
  return tasks.map(rawRow);
}

/** 一组任务的依赖。默认全部放行、不缓存、版本一致、预算充足。 */
interface HarnessDeps extends Partial<SchedulerDeps> {
  /** 覆盖 `execute` 的实现（默认立即成功）。 */
  execute?: (task: WarmTask, signal: AbortSignal) => Promise<void>;
}

interface Harness {
  clock: FakeClock;
  db: FakeDb;
  deps: SchedulerDeps;
  events: WarmEvent[];
  scheduler: WarmScheduler;
  /** 记录每次发号时的虚拟时刻。 */
  sendTimes: number[];
  /** 被 skip 的任务 id → 原因。 */
  skipped: Map<number, string>;
  /** 被完成的任务 id。 */
  completed: number[];
}

/**
 * 建一个调度器夹具。
 *
 * `sendTimes` 在 `onEvent` 的 `sent` 事件里记录 `at`——那就是**发号发起时刻**，
 * "发号间隔硬约束"与"并发不改总时长"两条断言都以它为唯一数据源。
 */
function harness(
  deps: HarnessDeps = {},
  opts: {
    intervalMs?: number;
    concurrency?: number;
    batchSize?: number;
    leaseMs?: number;
    heartbeatMs?: number;
  } = {},
): Harness {
  const clock = new FakeClock();
  const db = new FakeDb();
  const events: WarmEvent[] = [];
  const sendTimes: number[] = [];
  const skipped = new Map<number, string>();
  const completed: number[] = [];

  const { execute, ...rest } = deps;
  const base: SchedulerDeps = {
    execute:
      execute ??
      (async () => {
        // 默认立即成功
      }),
    isCached: () => false,
    isPromptVersionCurrent: () => true,
    canSpend: () => true,
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    onEvent: (e) => {
      events.push(e);
      if (e.type === 'sent') sendTimes.push(e.at);
      if (e.type === 'skipped') skipped.set(e.task.id, e.reason);
      if (e.type === 'progress') {
        // progress 事件只在 done 变化时关心；这里不做处理，测试直接看 db 调用。
      }
    },
    ...rest,
  };
  const scheduler = new WarmScheduler(db, base, opts);
  return { clock, db, deps: base, events, scheduler, sendTimes, skipped, completed };
}

/* ================================================================== */
/* 硬要求 1：发号间隔是硬约束                                            */
/* ================================================================== */

test('发号间隔硬约束：连发 5 次，任意相邻两次发起时刻差 >= interval（假时钟断言）', async () => {
  // 02 §6.3 第 1656 行：「任何两个出站请求的发起时刻至少间隔 1.1s」。
  // 用 500ms 的短间隔让假时钟推进更快，断言的是**关系**而不是具体秒数。
  const INTERVAL = 500;
  const h = harness({}, { intervalMs: INTERVAL, concurrency: 4, batchSize: 20 });
  // 一次性给 5 个任务（一批）
  h.db.leaseQueue.push(rows(task(1), task(2), task(3), task(4), task(5)));

  h.scheduler.start();
  await h.clock.advance(INTERVAL * 10);

  assert.equal(h.sendTimes.length, 5, '5 个任务都应发出');
  for (let i = 1; i < h.sendTimes.length; i += 1) {
    const gap = (h.sendTimes[i] as number) - (h.sendTimes[i - 1] as number);
    assert.ok(
      gap >= INTERVAL,
      `第 ${i} 次与第 ${i + 1} 次发号的间隔 ${gap}ms 必须 >= ${INTERVAL}ms（02:1656 硬约束）`,
    );
  }
  // 首发在 0，之后每次恰好 +INTERVAL（链式定时器不漂）
  assert.deepEqual(h.sendTimes, [0, 500, 1000, 1500, 2000]);
});

test('发号间隔硬约束：在途请求延迟 10 倍于 interval 时，间隔仍不缩短', async () => {
  // 若写成「await execute(); 再排下一个 interval」，慢请求会让间隔变成 interval + 延迟；
  // 若写成「完成就立刻发下一个」，间隔会塌陷到 0。两种错法都会被这条抓出来。
  const INTERVAL = 300;
  let resolveSlow: (() => void) | undefined;
  const h = harness(
    {
      execute: () =>
        new Promise<void>((resolve) => {
          resolveSlow = resolve;
        }),
    },
    { intervalMs: INTERVAL, concurrency: 4, batchSize: 20 },
  );
  h.db.leaseQueue.push(rows(task(1), task(2), task(3)));

  h.scheduler.start();
  await h.clock.advance(INTERVAL * 5);

  // 慢请求一个都没完成，但 3 个都已按节奏发出（并发只限在途，不阻发号）
  assert.equal(h.sendTimes.length, 3);
  assert.deepEqual(h.sendTimes, [0, INTERVAL, INTERVAL * 2]);

  resolveSlow?.();
});

test('发号间隔硬约束：定时器被提前触发（假时钟步进不等）也不会破约束', async () => {
  // tick 内的 `lastSendAt` 防御：即使排的定时器因为任何原因早到，也不会发出第二个请求。
  const INTERVAL = 1000;
  const h = harness({}, { intervalMs: INTERVAL, concurrency: 4, batchSize: 20 });
  h.db.leaseQueue.push(rows(task(1), task(2), task(3)));

  h.scheduler.start();
  // 以 1ms 为步长推进 3 个 interval——每步都可能触发 tick，但间隔必须守住
  for (let i = 0; i < INTERVAL * 3; i += 1) await h.clock.advance(1);

  assert.equal(h.sendTimes.length, 3, '0 / 1000 / 2000 三个槽');
  for (let i = 1; i < h.sendTimes.length; i += 1) {
    assert.ok(
      (h.sendTimes[i] as number) - (h.sendTimes[i - 1] as number) >= INTERVAL,
      '1ms 步长推进下间隔仍 >= interval',
    );
  }
});

/* ================================================================== */
/* 硬要求 2：concurrency 只限在途，不改总发号时长                        */
/* ================================================================== */

test('concurrency 不改总时长：1 与 4 两种并发，N 个任务的总发号时间都 ≈ N × interval', async () => {
  // 这是 05 §7.3 第 1469 行点名最容易写错的地方。断言两个并发档位的**发号时刻完全相同**——
  // 如果实现把并发当成吞吐旋钮（并发 4 → 时间 ÷ 4），这里会差 4 倍。
  //
  // 前提：单个请求的耗时 < interval（02 §6.5 实测 L0 1.03s、L1 1.59s，1.1s 发号下两者
  // 都在同一量级）。此时 `concurrency=1` 的在途上限**不会**成为瓶颈，所以两种并发
  // 必须给出逐点相同的发号时刻。请求耗时 > interval 的极端场景单独由下一条覆盖。
  const INTERVAL = 400;
  const N = 8;

  async function runWith(concurrency: number): Promise<{ times: number[]; maxInFlight: number }> {
    let inFlight = 0;
    let maxInFlight = 0;
    const tasks = Array.from({ length: N }, (_, i) => task(i + 1));
    const h = harness(
      {
        // 请求耗时 = 0.6 × interval（小于发号间隔，在途永不堆积）
        execute: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise<void>((resolve) => h.clock.setTimeoutFn(() => resolve(), INTERVAL * 0.6));
          inFlight -= 1;
        },
      },
      { intervalMs: INTERVAL, concurrency, batchSize: 20 },
    );
    h.db.leaseQueue.push(rows(...tasks));
    h.scheduler.start();
    await h.clock.advance(INTERVAL * (N + 10));
    return { times: h.sendTimes, maxInFlight };
  }

  const serial = await runWith(1);
  const parallel = await runWith(4);

  // 两种并发下的发号时刻完全相同
  assert.equal(serial.times.length, N);
  assert.equal(parallel.times.length, N);
  assert.deepEqual(parallel.times, serial.times, '并发从 1 改到 4，发号时刻不得改变');
  assert.deepEqual(serial.times, [0, 400, 800, 1200, 1600, 2000, 2400, 2800]);
  assert.equal(serial.times.at(-1), (N - 1) * INTERVAL, '总发号时间 = (N-1) × interval');
});

test('concurrency 只限在途：请求耗时 > interval 时，并发 4 仍守住发号节奏（网络等待重叠）', async () => {
  // 这条覆盖另一面：当单个请求耗时长达 3 × interval 时，并发 4 让 4 个请求同时在途，
  // 而**发号**仍严格每 interval 一次——这正是"并发只限在途、不改节奏"的直接证据。
  const INTERVAL = 100;
  const N = 10;
  let inFlight = 0;
  let maxInFlight = 0;
  const h = harness(
    {
      execute: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => h.clock.setTimeoutFn(() => resolve(), INTERVAL * 3));
        inFlight -= 1;
      },
    },
    { intervalMs: INTERVAL, concurrency: 4, batchSize: 20 },
  );
  h.db.leaseQueue.push(rows(...Array.from({ length: N }, (_, i) => task(i + 1))));

  h.scheduler.start();
  await h.clock.advance(INTERVAL * (N + 10));

  assert.equal(h.sendTimes.length, N, '10 个任务全部发出');
  assert.deepEqual(
    h.sendTimes,
    Array.from({ length: N }, (_, i) => i * INTERVAL),
    '即使请求耗时 3×interval，发号仍是 0/interval/2×interval…',
  );
  // 请求耗时 3×interval、发号间隔 interval → 稳态下恰好 3 个在途（t=0 的请求在 t=3×interval
  // 完成，那时才轮到下一个槽），上限 4 没被触到，说明在途容量有余量。
  assert.equal(maxInFlight, 3, '在途会重叠到 3 个（上限 4 未触顶）');
});

test('concurrency 只限在途：在途达到上限时暂停发号，完成后恢复', async () => {
  const INTERVAL = 100;
  const resolvers: Array<() => void> = [];
  const h = harness(
    {
      execute: () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    },
    { intervalMs: INTERVAL, concurrency: 2, batchSize: 20 },
  );
  h.db.leaseQueue.push(rows(task(1), task(2), task(3), task(4)));

  h.scheduler.start();
  await h.clock.advance(INTERVAL * 10);
  assert.equal(h.sendTimes.length, 2, '在途上限 2：只发 2 个，之后不发');

  // 完成一个（先冲刷微任务，让 in-flight 计数真的减掉）→ 下一个 interval 才发第 3 个
  resolvers[0]?.();
  await flush();
  await h.clock.advance(INTERVAL);
  assert.equal(h.sendTimes.length, 3, '有空位后恢复发号');

  resolvers[1]?.();
  resolvers[2]?.();
});

test('默认值：interval 1100ms、concurrency 4（02 §6.3 第 1656–1657 行）', async () => {
  const h = harness();
  assert.equal(DEFAULT_WARM_INTERVAL_MS, 1100);
  assert.equal(DEFAULT_WARM_CONCURRENCY, 4);
  assert.equal(h.scheduler.currentIntervalMs, 1100);
});

/* ================================================================== */
/* 硬要求 3：交互抢占                                                  */
/* ================================================================== */

test('交互抢占：requestInteractiveSlot 后，下一个槽位让给交互，预热顺延一个 interval 且不丢', async () => {
  // 02 §6.3 第 1683 行：抢占发生在发号槽，不打断在途。预热任务只是晚一个 interval。
  const INTERVAL = 500;
  let interactiveSent = false;
  const h = harness(
    {
      execute: async () => {
        // 占位
      },
    },
    { intervalMs: INTERVAL, concurrency: 4, batchSize: 20 },
  );
  h.db.leaseQueue.push(rows(task(1), task(2)));

  h.scheduler.start();
  // t=0 发了 task1
  assert.deepEqual(h.sendTimes, [0]);

  // 在下一个槽位之前登记一次交互抢占
  h.scheduler.requestInteractiveSlot();
  await h.clock.advance(INTERVAL);
  // t=500 的槽被交互占走（预热不发）
  assert.deepEqual(h.sendTimes, [0], '被抢占的槽位不发热请求');

  // 交互请求在别的路径发（这里模拟），下一个槽位预热恢复
  interactiveSent = true;
  await h.clock.advance(INTERVAL);
  assert.equal(h.sendTimes.length, 2, '预热在 t=1000 恢复，任务没丢');
  assert.deepEqual(h.sendTimes, [0, 1000]);
  assert.ok(interactiveSent);
});

test('交互抢占只影响发号槽，不打断在途：抢占时在途请求不被 abort', async () => {
  const signals: AbortSignal[] = [];
  const h = harness(
    {
      execute: (_task, signal) => {
        signals.push(signal);
        return new Promise<void>(() => {
          /* 永不完成 */
        });
      },
    },
    { intervalMs: 100, concurrency: 4, batchSize: 20 },
  );
  h.db.leaseQueue.push(rows(task(1), task(2)));
  h.scheduler.start();
  assert.equal(signals.length, 1);

  h.scheduler.requestInteractiveSlot();
  await h.clock.advance(100);

  assert.equal(signals[0]?.aborted, false, '在途请求的 signal 不得被 abort（02:1683）');
});

/* ================================================================== */
/* 硬要求 4：出队校验 prompt_version                                    */
/* ================================================================== */

test('prompt_version 不符：直接 skip("prompt-version-mismatch")，不调 execute', async () => {
  // 02 §6.4 第 1716 行。
  const executed: number[] = [];
  const h = harness(
    {
      execute: async (t) => {
        executed.push(t.id);
      },
      isPromptVersionCurrent: (t) => t.id !== 2, // id=2 版本不符
    },
    { intervalMs: 100, concurrency: 4, batchSize: 20 },
  );
  h.db.leaseQueue.push(rows(task(1), task(2), task(3)));

  h.scheduler.start();
  await h.clock.advance(1000);

  assert.deepEqual(executed, [1, 3], '版本不符的 id=2 不发请求');
  assert.equal(h.skipped.get(2), 'prompt-version-mismatch');
  assert.equal(h.sendTimes.length, 2, 'skip 不消耗发号槽');
});

/* ================================================================== */
/* 硬要求 5：幂等                                                      */
/* ================================================================== */

test('isCached 为真：直接 skip("already-cached")，不调 execute', async () => {
  // 02 §6.4 第 1714 行：先 SELECT 存在则 state=4。
  const executed: number[] = [];
  const h = harness(
    {
      execute: async (t) => {
        executed.push(t.id);
      },
      isCached: (t) => t.id === 2,
    },
    { intervalMs: 100, concurrency: 4, batchSize: 20 },
  );
  h.db.leaseQueue.push(rows(task(1), task(2)));

  h.scheduler.start();
  await h.clock.advance(1000);

  assert.deepEqual(executed, [1]);
  assert.equal(h.skipped.get(2), 'already-cached');
});

test('尽可能先查缓存：同一批里所有命中缓存的任务都在同一个 tick 内被 skip', async () => {
  // 02 §6.4 第 1714 行「执行前先 SELECT」——skip 不应该按发号节奏一个个来。
  const h = harness({ isCached: () => true }, { intervalMs: 100, concurrency: 4, batchSize: 20 });
  h.db.leaseQueue.push(rows(task(1), task(2), task(3)));
  h.scheduler.start();
  await h.clock.advance(10);

  assert.deepEqual([...h.skipped.keys()].sort(), [1, 2, 3], '同一个 tick 内全部 skip');
  assert.equal(h.sendTimes.length, 0, '没有任何请求');
});

/* ================================================================== */
/* 硬要求 6：成本护栏                                                  */
/* ================================================================== */

test('canSpend() 为假 → pause("budget")，不再发新请求；resume() 后恢复', async () => {
  let allow = false;
  const h = harness({ canSpend: () => allow }, { intervalMs: 100, concurrency: 4, batchSize: 20 });
  h.db.leaseQueue.push(rows(task(1), task(2)));

  h.scheduler.start();
  await h.clock.advance(1000);

  assert.equal(h.sendTimes.length, 0, '预算不足时一个都不发');
  const paused = h.events.filter((e) => e.type === 'paused');
  assert.equal(paused.length, 1);
  assert.equal(paused[0]?.type === 'paused' ? paused[0].reason : null, 'budget');

  // 恢复预算并 resume
  allow = true;
  h.scheduler.resume();
  await h.clock.advance(1000);
  assert.equal(h.sendTimes.length, 2, '恢复后继续发');
});

/* ================================================================== */
/* 硬要求 7：心跳续租                                                  */
/* ================================================================== */

test('心跳：每 heartbeatMs 对当前在途的 id 调 renewLease', async () => {
  const HEARTBEAT = 300;
  const h = harness(
    {
      execute: () => new Promise<void>(() => {
        /* 永不完成，保持在途 */
      }),
    },
    { intervalMs: 100, concurrency: 4, batchSize: 20, heartbeatMs: HEARTBEAT, leaseMs: 120_000 },
  );
  h.db.leaseQueue.push(rows(task(1), task(2)));

  h.scheduler.start();
  await h.clock.advance(HEARTBEAT * 3 + 50);

  // renewLease 走 prepare().run()，参数是 (leaseMs 后的时刻, now, ...ids)。
  // 统计所有 UPDATE ... lease_until = ? 调用里出现的 id。
  const renewedIds = new Set<number>();
  for (const call of h.db.calls) {
    if (call.sql.includes('SET lease_until') && call.sql.includes('state = 1')) {
      for (const p of call.params) if (typeof p === 'number' && p > 1000) renewedIds.add(p);
    }
  }
  // 至少要有心跳发生（3 次 HEARTBEAT 内应有 >= 2 次续租）
  const heartbeatCalls = h.db.calls.filter(
    (c) => c.sql.includes('SET lease_until') && c.sql.includes('state = 1'),
  );
  assert.ok(heartbeatCalls.length >= 2, `应发生 >= 2 次心跳，实际 ${heartbeatCalls.length}`);
  // 每次心跳的参数里都带着已租出的 id（1 和/或 2）
  assert.ok(heartbeatCalls.some((c) => c.params.includes(1)), '心跳应续租在途任务 id=1');
});

/* ================================================================== */
/* 硬要求 8：stop() 不打断在途                                          */
/* ================================================================== */

test('stop() 不打断在途：等所有在途 settle 后才 resolve，且 signal 从未 abort', async () => {
  const INTERVAL = 100;
  const signals: AbortSignal[] = [];
  const resolvers: Array<() => void> = [];
  const h = harness(
    {
      execute: (_task, signal) => {
        signals.push(signal);
        return new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      },
    },
    { intervalMs: INTERVAL, concurrency: 4, batchSize: 20 },
  );
  h.db.leaseQueue.push(rows(task(1), task(2)));

  h.scheduler.start();
  await h.clock.advance(INTERVAL * 3);
  assert.equal(signals.length, 2, '两个都在途');

  // 开始 stop，但先不 settle
  let stopResolved = false;
  const stopping = h.scheduler.stop().then(() => {
    stopResolved = true;
  });

  await Promise.resolve();
  await Promise.resolve();
  assert.equal(stopResolved, false, '在途未 settle 前 stop() 不得 resolve');
  assert.deepEqual(signals.map((s) => s.aborted), [false, false], 'stop() 不 abort 在途');

  // 不再发新的
  await h.clock.advance(INTERVAL * 10);
  assert.equal(h.sendTimes.length, 2, 'stop() 之后不再发号');

  // 逐个 settle
  resolvers[0]?.();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(stopResolved, false, '还剩一个在途，stop() 未完成');

  resolvers[1]?.();
  await stopping;
  assert.equal(stopResolved, true);
  assert.equal(h.scheduler.stats.failed, 0);
});

test('stop() 之后定时器清空（不会留下竞态的 tick）', async () => {
  const h = harness({}, { intervalMs: 100, concurrency: 4, batchSize: 20 });
  h.scheduler.start();
  await h.scheduler.stop();
  assert.equal(h.clock.pendingTimers, 0, 'stop() 后没有残留定时器');
});

/* ================================================================== */
/* 硬要求 9：429 自适应                                                */
/* ================================================================== */

test('429 自适应：连续 3 次 → 间隔翻倍（1100 → 2200）并暂停 10 分钟', async () => {
  // 02 §6.3 第 1671 行。
  const h = harness({}, { intervalMs: MIN_WARM_INTERVAL_MS, concurrency: 4, batchSize: 20 });
  assert.equal(h.scheduler.currentIntervalMs, 1100);

  h.scheduler.noteRateLimited(0);
  h.scheduler.noteRateLimited(0);
  assert.equal(h.scheduler.currentIntervalMs, 1100, '2 次还不够');

  h.scheduler.noteRateLimited(0);
  assert.equal(h.scheduler.currentIntervalMs, 2200, '连续 3 次 → 翻倍');

  const paused = h.events.filter((e) => e.type === 'paused' && e.reason === 'rate-limited');
  assert.equal(paused.length, 1);
  assert.equal(RATE_LIMIT_PAUSE_MS, 600_000, '暂停 10 分钟');
  assert.equal(paused[0]?.type === 'paused' ? paused[0].at : null, 0);
});

test('429 自适应：上限 4400ms（再触发一次也只能到 4400）', async () => {
  const h = harness({}, { intervalMs: MIN_WARM_INTERVAL_MS, concurrency: 4, batchSize: 20 });
  // 触发三次（每次 3 连击）：1100 → 2200 → 4400 → 仍是 4400
  for (let round = 0; round < 4; round += 1) {
    for (let i = 0; i < CONSECUTIVE_RATE_LIMIT_THRESHOLD; i += 1) h.scheduler.noteRateLimited(0);
    // 每次触发后都进入暂停，手动 resume 才能继续触发下一轮
    h.scheduler.resume();
  }
  assert.equal(h.scheduler.currentIntervalMs, MAX_WARM_INTERVAL_MS);
  assert.equal(MAX_WARM_INTERVAL_MS, 4400);
});

test('429 自适应：成功会清零"连续"计数，跨过成功就不翻倍', async () => {
  const h = harness({}, { intervalMs: MIN_WARM_INTERVAL_MS, concurrency: 4, batchSize: 20 });
  h.scheduler.noteRateLimited(0);
  h.scheduler.noteRateLimited(0);
  h.scheduler.noteSuccess(0); // 中间成功一次 → 连续计数清零
  h.scheduler.noteRateLimited(0);
  h.scheduler.noteRateLimited(0);
  assert.equal(h.scheduler.currentIntervalMs, 1100, '中间有成功，不算"连续 3 次"');
});

test('429 自适应：成功后间隔 ×0.9，下限 1100ms', async () => {
  // 02 §6.3 第 1675 行：「429 率 = 0 且 p95 延迟未上升 → 发号间隔 ×0.9（下限 1.1s）」。
  const h = harness({}, { intervalMs: MIN_WARM_INTERVAL_MS, concurrency: 4, batchSize: 20 });
  // 先顶到 2200
  for (let i = 0; i < CONSECUTIVE_RATE_LIMIT_THRESHOLD; i += 1) h.scheduler.noteRateLimited(0);
  h.scheduler.resume();
  assert.equal(h.scheduler.currentIntervalMs, 2200);

  // 100 个成功 → 2200 × 0.9 = 1980
  for (let i = 0; i < 100; i += 1) h.scheduler.noteSuccess(0);
  assert.equal(h.scheduler.currentIntervalMs, 1980);

  // 再来几个窗口 → 会往下探，但不能低于 1100
  for (let i = 0; i < 100 * 20; i += 1) h.scheduler.noteSuccess(0);
  assert.equal(h.scheduler.currentIntervalMs, MIN_WARM_INTERVAL_MS, '下限 1100ms');
});

test('429 自适应：限速暂停到点后自动 resume，无需手动调用', async () => {
  const h = harness({}, { intervalMs: MIN_WARM_INTERVAL_MS, concurrency: 4, batchSize: 20 });
  h.scheduler.start();

  for (let i = 0; i < CONSECUTIVE_RATE_LIMIT_THRESHOLD; i += 1) h.scheduler.noteRateLimited(0);
  assert.equal(h.events.filter((e) => e.type === 'paused').length, 1);

  // 推进 10 分钟
  await h.clock.advance(RATE_LIMIT_PAUSE_MS - 1);
  assert.equal(h.events.filter((e) => e.type === 'resumed').length, 0, '未到点不恢复');
  await h.clock.advance(1);
  assert.equal(h.events.filter((e) => e.type === 'resumed').length, 1, '到点自动恢复');
});

/* ================================================================== */
/* 硬要求 10：不用 setInterval                                         */
/* ================================================================== */

test('不使用 setInterval：只登记链式 setTimeout（stop 后零残留）', async () => {
  // 源码层面没法在运行期断言"没调 setInterval"（那需要 mock 全局），
  // 所以从行为侧证明：任意时刻最多只有 1 个 tick 定时器在排队，且 stop() 能全部清掉。
  const h = harness({}, { intervalMs: 100, concurrency: 4, batchSize: 20 });
  h.db.leaseQueue.push(rows(task(1), task(2), task(3)));
  h.scheduler.start();
  await h.clock.advance(50);
  // tick + 可能的心跳，最多 2 个；不存在"每个任务一个定时器"的堆积
  assert.ok(h.clock.pendingTimers <= 2, `定时器应 <= 2 个（链式 + 心跳），实际 ${h.clock.pendingTimers}`);
  await h.scheduler.stop();
  assert.equal(h.clock.pendingTimers, 0);
});

/* ================================================================== */
/* 成功 / 失败 / 统计                                                  */
/* ================================================================== */

test('成功：complete 被调用（state=2），sent 与 done 计数正确', async () => {
  const h = harness({}, { intervalMs: 100, concurrency: 4, batchSize: 20 });
  h.db.stats = { pending: 1, leased: 0, done: 1, skipped: 0, total: 2 };
  h.db.leaseQueue.push(rows(task(1)));
  h.scheduler.start();
  await h.clock.advance(500);

  const completes = h.db.calls.filter((c) => c.sql.includes('SET state = 2'));
  assert.equal(completes.length, 1, '成功后应 complete');
  assert.equal(h.scheduler.stats.sent, 1);
});

test('失败：retryLater 被调用（attempts+1），failed 计数增加，事件带 err', async () => {
  const boom = new Error('gateway down');
  const h = harness(
    {
      execute: async () => {
        throw boom;
      },
    },
    { intervalMs: 100, concurrency: 4, batchSize: 20 },
  );
  h.db.leaseQueue.push(rows(task(1)));
  h.scheduler.start();
  await h.clock.advance(500);

  const retries = h.db.calls.filter((c) => c.sql.includes('attempts = attempts + 1'));
  assert.equal(retries.length, 1);
  assert.equal(h.scheduler.stats.failed, 1);
  const failed = h.events.filter((e) => e.type === 'failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.type === 'failed' ? failed[0].err : null, boom);
});

test('execute 同步 throw 也被当作失败处理（不会从定时器冒成 uncaught）', async () => {
  const h = harness(
    {
      execute: () => {
        throw new Error('config invalid');
      },
    },
    { intervalMs: 100, concurrency: 4, batchSize: 20 },
  );
  h.db.leaseQueue.push(rows(task(1)));
  h.scheduler.start();
  await h.clock.advance(500);

  assert.equal(h.scheduler.stats.failed, 1);
  const retries = h.db.calls.filter((c) => c.sql.includes('attempts = attempts + 1'));
  assert.equal(retries.length, 1, '同步 throw 也走 retryLater');
});

/* ================================================================== */
/* 构造参数校验                                                        */
/* ================================================================== */

test('构造参数：concurrency < 1 / interval <= 0 / batchSize < 1 抛 RangeError', async () => {
  assert.throws(() => harness({}, { concurrency: 0 }), RangeError);
  assert.throws(() => harness({}, { intervalMs: 0 }), RangeError);
  assert.throws(() => harness({}, { batchSize: 0 }), RangeError);
});

test('空队列：不发号也不停摆（warm_queue 是长期队列，随时可能入队）', async () => {
  const h = harness({}, { intervalMs: 100, concurrency: 4, batchSize: 20 });
  h.scheduler.start();
  await h.clock.advance(1000);
  assert.equal(h.sendTimes.length, 0);
  // 仍在运行：后续入队能发出来
  h.db.leaseQueue.push(rows(task(1)));
  await h.clock.advance(100);
  assert.equal(h.sendTimes.length, 1, '空转之后仍能接新任务');
});
