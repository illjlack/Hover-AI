/**
 * `src/core/prefetch.ts` 的单元测试（`docs/design/03-extension-arch.md` §5.1–§5.6）。
 *
 * 口径：本模块的价值全在「什么情况下不发」，所以测试的主线是**跳过原因的 8 个桶
 * 每条至少一个用例**，加上若干「不许发生」的断言：
 * - 不许打真实网关：`fire` 全部是假函数，测试进程没有任何网络代码；
 * - 不许泄漏定时器：用注入的假定时器，suspend / 跨符号 / 编辑后断言「fire 未发生」；
 * - 不许 unhandled rejection：`fire` reject 时用 `process.on('unhandledRejection')` 观察。
 *
 * 时间全部是「注入的假时钟 + 假定时器」，不 sleep 真实时间，因此用例之间互不依赖，
 * 也不会有 flaky 的时序。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { Prefetcher } from '../../src/core/prefetch.ts';
import type { PrefetchDeps, PrefetchRequest, SkipReason } from '../../src/core/prefetch.ts';
import { InflightMap } from '../../src/core/inflight.ts';

// ---------------------------------------------------------------- 测试脚手架

/** 假定时器：手动 `fire()` 推进，「clear 过的会不会被触发」由 `cleared` 判定。 */
class FakeTimers {
  #nextId = 1;
  readonly #pending = new Map<number, () => void>();
  readonly cleared = new Set<number>();

  set = (fn: () => void, _ms: number): unknown => {
    const id = this.#nextId;
    this.#nextId += 1;
    this.#pending.set(id, fn);
    return id;
  };

  clear = (handle: unknown): void => {
    const id = handle as number;
    this.cleared.add(id);
    this.#pending.delete(id);
  };

  /** 触发所有仍在等待的回调（模拟「时间到了」）。 */
  fireAll(): void {
    const fns = [...this.#pending.values()];
    this.#pending.clear();
    for (const fn of fns) fn();
  }

  /** 当前真正待触发的数量。 */
  get size(): number {
    return this.#pending.size;
  }
}

/** 一份可逐项覆写的依赖；测试只改自己关心的字段。 */
interface Harness {
  deps: PrefetchDeps;
  timers: FakeTimers;
  fired: { req: PrefetchRequest; signal: AbortSignal }[];
  errors: { reason: string; err: unknown }[];
  clock: { now: number; lastEdit: number };
}

function makeHarness(overrides: Partial<PrefetchDeps> = {}): Harness {
  const timers = new FakeTimers();
  const fired: { req: PrefetchRequest; signal: AbortSignal }[] = [];
  const errors: { reason: string; err: unknown }[] = [];
  const clock = { now: 10_000, lastEdit: 0 };

  const deps: PrefetchDeps = {
    isCached: () => false,
    budgetRemainingRatio: () => 1,
    isGatewayUsable: () => true,
    fire: (req, signal) => {
      fired.push({ req, signal });
      return Promise.resolve();
    },
    isEnabled: () => true,
    lastEditTs: () => clock.lastEdit,
    now: () => clock.now,
    setTimer: timers.set,
    clearTimer: timers.clear,
    onError: (reason, err) => errors.push({ reason, err }),
    ...overrides,
  };

  return { deps, timers, fired, errors, clock };
}

function req(key: string, extra: Partial<PrefetchRequest> = {}): PrefetchRequest {
  return { key, symbolId: `sym-${key}`, fileId: 'file-a', documentVersion: 1, ...extra };
}

const AT_CURSOR = { isMouse: false, isMultiLineSelection: false };

/** 跳过统计里的一个桶。 */
function skipped(p: Prefetcher, reason: SkipReason): number {
  return p.skipStats[reason];
}

// ---------------------------------------------------------------- 正常发出

test('onCursorMoved: 防抖到点后发出一次，计数正确', () => {
  const h = makeHarness();
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  assert.equal(h.timers.size, 1, '调度后应有一个待触发的定时器');
  assert.equal(h.fired.length, 0, '防抖期内不许发');

  h.timers.fireAll();
  assert.equal(h.fired.length, 1);
  assert.equal(h.fired[0]?.req.key, 'a');
  assert.equal(p.firedCount, 1);
  assert.equal(h.fired[0]?.signal.aborted, false);
});

test('onCursorMoved: delay 内移动两次只发最后一次', () => {
  const h = makeHarness();
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  p.onCursorMoved(req('b'), AT_CURSOR);
  // 第一次的定时器被 clear 掉，只剩第二个。
  assert.equal(h.timers.size, 1);
  assert.equal(h.timers.cleared.size, 1);

  h.timers.fireAll();
  assert.equal(h.fired.length, 1);
  assert.equal(h.fired[0]?.req.key, 'b');
});

test('onCursorMoved: 同一位移不重复（same-position）', () => {
  const h = makeHarness();
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  const r = req('a');
  p.onCursorMoved(r, AT_CURSOR);
  h.timers.fireAll();
  p.onCursorMoved(r, AT_CURSOR);
  h.timers.fireAll();

  assert.equal(h.fired.length, 1);
  assert.equal(skipped(p, 'same-position'), 1);
});

test('onCursorMoved: 同一 key 但文档版本变了视为新位移', async () => {
  const h = makeHarness();
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a', { documentVersion: 1 }), AT_CURSOR);
  h.timers.fireAll();
  // 等第一条落定：合流判定会把「仍在途的同 key」当作重复，这是 §5.5 的语义。
  await new Promise((resolve) => setImmediate(resolve));
  p.onCursorMoved(req('a', { documentVersion: 2 }), AT_CURSOR);
  h.timers.fireAll();

  assert.equal(h.fired.length, 2);
  assert.equal(skipped(p, 'same-position'), 0);
});

// ---------------------------------------------------------------- 8 种跳过原因

test('skip: disabled —— hoverAi.enabled === false 时彻底安静（03 §5.6）', () => {
  const h = makeHarness({ isEnabled: () => false });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();

  assert.equal(h.fired.length, 0);
  assert.equal(h.timers.size, 0, '关闭时连定时器都不建');
  assert.equal(skipped(p, 'disabled'), 1);
});

test('skip: prefetch-off —— delayMs === 0 即关闭预取（03 §5.3）', () => {
  const h = makeHarness();
  const p = new Prefetcher(h.deps, { delayMs: 0 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  p.onCursorMoved(req('b'), AT_CURSOR);
  h.timers.fireAll();

  assert.equal(h.fired.length, 0, 'delayMs=0 一次都不发');
  assert.equal(p.firedCount, 0);
  assert.equal(skipped(p, 'prefetch-off'), 2);
});

test('skip: multi-line-selection —— 鼠标跨行选区直接返回（03 §5.4 第 1 行）', () => {
  const h = makeHarness();
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), { isMouse: true, isMultiLineSelection: true });
  h.timers.fireAll();

  assert.equal(h.fired.length, 0);
  assert.equal(h.timers.size, 0, '跨行选区不建定时器');
  assert.equal(skipped(p, 'multi-line-selection'), 1);
});

test('skip: 键盘跨行选区仍然预取（只拦鼠标）', () => {
  const h = makeHarness();
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), { isMouse: false, isMultiLineSelection: true });
  h.timers.fireAll();

  assert.equal(h.fired.length, 1);
});

test('skip: already-cached —— LRU 已有 L0（03 §5.4 第 7 行）', () => {
  const h = makeHarness({ isCached: (key) => key === 'cached' });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('cached'), AT_CURSOR);
  h.timers.fireAll();

  assert.equal(h.fired.length, 0);
  assert.equal(skipped(p, 'already-cached'), 1);
});

test('skip: budget-low —— 预算剩余 < 20% 不发，恰好 20% 仍发（03 §5.4 第 5 行）', () => {
  let ratio = 0.19;
  const h = makeHarness({ budgetRemainingRatio: () => ratio });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();
  assert.equal(h.fired.length, 0);
  assert.equal(skipped(p, 'budget-low'), 1);

  // 边界：0.2 不算「< 20%」，应当发出。
  ratio = 0.2;
  p.onCursorMoved(req('b'), AT_CURSOR);
  h.timers.fireAll();
  assert.equal(h.fired.length, 1);
});

test('skip: budget-low —— 注入的 NaN 视为预算不足（不发）', () => {
  const h = makeHarness({ budgetRemainingRatio: () => Number.NaN });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();

  assert.equal(h.fired.length, 0);
  assert.equal(skipped(p, 'budget-low'), 1);
});

test('skip: gateway-unusable —— 网关离线/退避（03 §5.4 第 6 行）', () => {
  const h = makeHarness({ isGatewayUsable: () => false });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();

  assert.equal(h.fired.length, 0);
  assert.equal(skipped(p, 'gateway-unusable'), 1);
});

test('skip: typing —— 编辑后 2s 内不预取，满 2s 后恢复（03 §5.6 最后一条）', () => {
  const h = makeHarness();
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  // 现在 10000，上次编辑 9000：距编辑 1000ms < 2000。
  h.clock.now = 10_000;
  h.clock.lastEdit = 9_000;
  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();
  assert.equal(h.fired.length, 0);
  assert.equal(skipped(p, 'typing'), 1);

  // 恰好 2000ms：用 `<` 判定，视为已过窗口。
  h.clock.now = 11_000;
  p.onCursorMoved(req('b'), AT_CURSOR);
  h.timers.fireAll();
  assert.equal(h.fired.length, 1);
});

test('skip: same-position 与其它桶互相独立、计数可累加', () => {
  const h = makeHarness({ isGatewayUsable: (() => {
    let first = true;
    return () => {
      const v = first;
      first = false;
      return !v; // 第一次 false（不可用），之后 true
    };
  })() });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();
  p.onCursorMoved(req('a'), AT_CURSOR); // 未发出过（上一次被 gateway 拦下）→ 仍会调度
  h.timers.fireAll();

  assert.equal(skipped(p, 'gateway-unusable'), 1);
  assert.equal(h.fired.length, 1, '第二次网关可用，正常发出');
});

test('skip: budget-low 先于 gateway-unusable 判定（伪代码顺序）', () => {
  const h = makeHarness({
    budgetRemainingRatio: () => 0.1,
    isGatewayUsable: () => false,
  });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();

  assert.equal(h.fired.length, 0);
  assert.equal(skipped(p, 'budget-low'), 1, '预算判定在前（03 §5.4 第 5 行）');
  assert.equal(skipped(p, 'gateway-unusable'), 0);
});

test('skip: gateway-unusable 先于 already-cached 判定（伪代码顺序）', () => {
  const h = makeHarness({
    isGatewayUsable: () => false,
    isCached: () => true,
  });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();

  assert.equal(skipped(p, 'gateway-unusable'), 1, '网关判定在前（03 §5.4 第 6 行）');
  assert.equal(skipped(p, 'already-cached'), 0);
});

// ---------------------------------------------------------------- 真实悬停

test('onRealHover: 不 abort 在途预取，且清掉防抖定时器（03 §5.4 表格第 2 行）', () => {
  const h = makeHarness({
    fire: (firedReq, signal) => {
      h.fired.push({ req: firedReq, signal });
      return new Promise<void>(() => {});
    },
  });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  const target = req('target');
  p.onCursorMoved(target, AT_CURSOR);
  h.timers.fireAll();
  assert.equal(p.inflightCount, 1, '在途预取应保留给悬停路径合流');

  const signal = h.fired[0]?.signal;
  assert.ok(signal !== undefined);

  // 用哨兵替换 abort，确认 onRealHover 连一次都没碰过它（03 §5.4 表格第 2 行）。
  const origAbort = AbortController.prototype.abort;
  let abortedCalls = 0;
  AbortController.prototype.abort = function patched(this: AbortController): void {
    abortedCalls += 1;
    origAbort.call(this);
  };
  try {
    p.onRealHover(target);
    assert.equal(abortedCalls, 0, 'onRealHover 绝不能 abort（否则 provideHover 会报错）');
  } finally {
    AbortController.prototype.abort = origAbort;
  }

  assert.equal(signal.aborted, false);
  assert.equal(p.inflightCount, 1, '在途预取必须留给悬停路径 await');

  // 收尾：让这个未落定的 promise 的 signal 被 abort，不影响其它用例。
  p.onSuspend();
});

test('onRealHover: 清掉待发的防抖定时器', () => {
  const h = makeHarness();
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  const r = req('a');
  p.onCursorMoved(r, AT_CURSOR);
  assert.equal(h.timers.size, 1);

  p.onRealHover(r);
  assert.equal(h.timers.size, 0, '用户已经在看，不需要等 delay 再预取');
  h.timers.fireAll();
  assert.equal(h.fired.length, 0);
});

test('onRealHover 后再 onCursorLeft：被消费的符号不被 abort', () => {
  const release: (() => void)[] = [];
  const h = makeHarness({
    fire: (firedReq, signal) => {
      h.fired.push({ req: firedReq, signal });
      return new Promise<void>((resolve) => release.push(resolve));
    },
  });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  const r = req('a');
  p.onCursorMoved(r, AT_CURSOR);
  h.timers.fireAll();
  p.onRealHover(r);

  p.onCursorLeft(r.symbolId);
  assert.equal(h.fired[0]?.signal.aborted, false, '正在被悬停消费的请求必须留活');
  assert.equal(p.inflightCount, 1);

  release.forEach((fn) => fn());
});

test('onRealHover 的豁免随预取落定失效：之后 onCursorLeft 照常取消', async () => {
  const releases: (() => void)[] = [];
  const h = makeHarness({
    fire: (firedReq, signal) => {
      h.fired.push({ req: firedReq, signal });
      return new Promise<void>((resolve) => releases.push(resolve));
    },
  });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  const first = req('a');
  p.onCursorMoved(first, AT_CURSOR);
  h.timers.fireAll();
  p.onRealHover(first);
  p.onCursorLeft(first.symbolId);
  assert.equal(h.fired[0]?.signal.aborted, false, '在途期间豁免');

  // 那条预取落定后，同一符号的下一轮 onCursorLeft 必须恢复取消能力。
  releases[0]?.();
  await new Promise((resolve) => setImmediate(resolve));

  p.onCursorMoved(req('a', { documentVersion: 2 }), AT_CURSOR);
  h.timers.fireAll();
  p.onCursorLeft(first.symbolId);
  assert.equal(h.fired[1]?.signal.aborted, true, '豁免不得变成永久免疫');
});

test('onCursorLeft: abort 该符号的在途预取', () => {
  const h = makeHarness({
    fire: (firedReq, signal) => {
      h.fired.push({ req: firedReq, signal });
      return new Promise<void>(() => {});
    },
  });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();
  const signal = h.fired[0]?.signal;
  assert.ok(signal !== undefined);

  p.onCursorLeft('sym-a');
  assert.equal(signal.aborted, true);
  assert.equal(p.inflightCount, 0);
});

test('onCursorLeft: 清掉该符号待发的定时器（不得在光标走后再发）', () => {
  const h = makeHarness();
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  p.onCursorLeft('sym-a');
  h.timers.fireAll();

  assert.equal(h.fired.length, 0);
  assert.equal(h.timers.size, 0);
});

test('onCursorLeft: 只动目标符号，其它符号的在途预取保留', () => {
  const h = makeHarness({
    fire: (firedReq, signal) => {
      h.fired.push({ req: firedReq, signal });
      return new Promise<void>(() => {});
    },
  });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();
  p.onCursorMoved(req('b'), AT_CURSOR);
  h.timers.fireAll();
  assert.equal(p.inflightCount, 2);

  p.onCursorLeft('sym-a');
  assert.equal(p.inflightCount, 1);
  assert.equal(h.fired[0]?.signal.aborted, true);
  assert.equal(h.fired[1]?.signal.aborted, false);
});

test('onFileEdited: 只 abort 该文件的，其它文件保留（03 §5.4 表格第 3 行）', () => {
  const h = makeHarness({
    fire: (firedReq, signal) => {
      h.fired.push({ req: firedReq, signal });
      return new Promise<void>(() => {});
    },
  });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a', { fileId: 'file-a' }), AT_CURSOR);
  h.timers.fireAll();
  p.onCursorMoved(req('b', { fileId: 'file-b' }), AT_CURSOR);
  h.timers.fireAll();

  p.onFileEdited('file-a');
  assert.equal(h.fired[0]?.signal.aborted, true);
  assert.equal(h.fired[1]?.signal.aborted, false);
  assert.equal(p.inflightCount, 1);
});

test('onFileEdited: 该文件的待发定时器被清掉', () => {
  const h = makeHarness();
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a', { fileId: 'file-a' }), AT_CURSOR);
  p.onFileEdited('file-a');
  h.timers.fireAll();

  assert.equal(h.fired.length, 0);
});

test('onSuspend: abort 全部、清定时器，之后 onCursorMoved 不再发出（直到 onResume）', () => {
  const h = makeHarness({
    fire: (firedReq, signal) => {
      h.fired.push({ req: firedReq, signal });
      return new Promise<void>(() => {});
    },
  });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();
  // 再排一个待发的，模拟「防抖窗口里失焦」。
  p.onCursorMoved(req('b'), AT_CURSOR);
  assert.equal(h.timers.size, 1);

  p.onSuspend();
  assert.equal(h.fired[0]?.signal.aborted, true);
  assert.equal(p.inflightCount, 0);
  assert.equal(h.timers.size, 0, 'suspend 必须清定时器');

  h.timers.fireAll();
  assert.equal(h.fired.length, 1, 'suspend 后定时器不得再触发 fire');

  // 暂停期间继续移动：一次都不许发。
  p.onCursorMoved(req('c'), AT_CURSOR);
  assert.equal(h.timers.size, 0, '暂停期间不建定时器');
  h.timers.fireAll();
  assert.equal(h.fired.length, 1);

  // 恢复后照常。
  p.onResume();
  p.onCursorMoved(req('d'), AT_CURSOR);
  h.timers.fireAll();
  assert.equal(h.fired.length, 2);
});

// ---------------------------------------------------------------- 静默失败

test('fire reject: 不抛到调用方，只经 onError 上报，且 unhandledRejection 为空', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const boom = new Error('网关 503');
    const h = makeHarness({ fire: () => Promise.reject(boom) });
    const p = new Prefetcher(h.deps, { delayMs: 500 });

    p.onCursorMoved(req('a'), AT_CURSOR);
    assert.doesNotThrow(() => h.timers.fireAll());
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(h.fired.length, 0, 'harness 的 fire 被覆盖，不发真实请求');
    assert.equal(h.errors.length, 1);
    assert.equal(h.errors[0]?.reason, 'fire-failed');
    assert.equal(h.errors[0]?.err, boom);
    assert.deepEqual(unhandled, [], '预取失败绝不能变成 unhandled rejection');
    assert.equal(p.inflightCount, 0, '失败后条目必须移除');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('fire 同步抛错: 被捕获并上报，条目不留', () => {
  const boom = new Error('同步炸了');
  const h = makeHarness({
    fire: () => {
      throw boom;
    },
  });
  const p = new Prefetcher(h.deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  assert.doesNotThrow(() => h.timers.fireAll());

  assert.equal(p.inflightCount, 0);
  assert.equal(h.errors.length, 1);
  assert.equal(h.errors[0]?.err, boom);
});

test('不传 onError 时失败完全静默', async () => {
  const timers = new FakeTimers();
  const deps: PrefetchDeps = {
    isCached: () => false,
    budgetRemainingRatio: () => 1,
    isGatewayUsable: () => true,
    fire: () => Promise.reject(new Error('没人听的错误')),
    isEnabled: () => true,
    lastEditTs: () => 0,
    now: () => 10_000,
    setTimer: timers.set,
    clearTimer: timers.clear,
  };
  const p = new Prefetcher(deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  assert.doesNotThrow(() => timers.fireAll());
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(p.inflightCount, 0);
});

// ---------------------------------------------------------------- 与合流表联动

test('InflightMap: 同 key 已在途时预取不重复发', () => {
  const h = makeHarness();
  const inflight = new InflightMap<void>();
  const deps: PrefetchDeps = { ...h.deps, inflight };
  const p = new Prefetcher(deps, { delayMs: 500 });

  // 模拟「用户先真的悬停，请求已在跑」。
  inflight.run('a', () => new Promise<void>(() => {}));

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();

  assert.equal(h.fired.length, 0);
  assert.equal(skipped(p, 'same-position'), 1);
});

test('InflightMap: 取消预取时把条目从合流表摘掉', () => {
  const h = makeHarness({
    fire: (firedReq, signal) => {
      h.fired.push({ req: firedReq, signal });
      return new Promise<void>(() => {});
    },
  });
  const inflight = new InflightMap<void>();
  const deps: PrefetchDeps = { ...h.deps, inflight };
  const p = new Prefetcher(deps, { delayMs: 500 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();
  // 模拟 fire 实现把自己注册进合流表。
  inflight.run('a', () => new Promise<void>(() => {}));
  assert.equal(inflight.has('a'), true);

  p.onCursorLeft('sym-a');
  assert.equal(inflight.has('a'), false, '取消要同时清合流表，否则悬停会 await 一个已 abort 的 promise');
  assert.equal(p.inflightCount, 0);
});

// ---------------------------------------------------------------- 诊断

test('诊断: skipStats 返回副本，外部修改不影响内部', () => {
  const h = makeHarness({ isEnabled: () => false });
  const p = new Prefetcher(h.deps, { delayMs: 500 });
  p.onCursorMoved(req('a'), AT_CURSOR);

  const snapshot = p.skipStats as Record<SkipReason, number>;
  snapshot.disabled = 999;

  assert.equal(p.skipStats.disabled, 1);
});

test('诊断: interactiveInflightAtLimit 只读，达到上限不触发取消', () => {
  const h = makeHarness({
    fire: (firedReq, signal) => {
      h.fired.push({ req: firedReq, signal });
      return new Promise<void>(() => {});
    },
  });
  const p = new Prefetcher(h.deps, { delayMs: 500, maxInteractiveInflight: 2 });

  p.onCursorMoved(req('a'), AT_CURSOR);
  h.timers.fireAll();
  assert.equal(p.interactiveInflightAtLimit, false);

  p.onCursorMoved(req('b'), AT_CURSOR);
  h.timers.fireAll();
  assert.equal(p.interactiveInflightAtLimit, true);
  // 只读：到达上限也不会自己取消任何一个（交互抢占归 M4 接线）。
  assert.equal(p.inflightCount, 2);
  assert.equal(h.fired[0]?.signal.aborted, false);
  assert.equal(h.fired[1]?.signal.aborted, false);
});
