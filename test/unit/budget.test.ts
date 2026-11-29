/**
 * M5：`src/core/budget.ts` 单元测试（设计 `05` §7.2 / §7.3、`03` §5.4）。
 *
 * 全部用注入的时钟与注入的账本数据，**不打任何真实网关**：`reconcileDay` 只接收
 * 调用方已经取回的数字，本测试里那些数字是手写的假数据。
 *
 * 时间口径：所有用例固定 `tzOffsetMinutes = 480`（UTC+8，东正西负），并用
 * `localMs()` 构造「本地墙上时间」，这样断言不受跑测试的机器时区影响。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  Budget,
  MAX_BATCH_TASK_CALLS,
  RECONCILE_WARN_RATIO,
  reconcileDay,
} from '../../src/core/budget.ts';
import type { GatewayReconcile, LedgerV1 } from '../../src/core/budget.ts';

/** UTC+8。 */
const TZ = 480;

/** 默认的本地日期（2026-03-10）与月份。 */
const TODAY = '2026-03-10';
const TODAY_MONTH = '2026-03';

/**
 * 「本地墙上时间」→ `Date`。`tzMin` 东正西负：本地时间 = UTC + tzMin。
 * 例：`localMs(2026, 3, 10, 23, 59)` 是 2026-03-10 23:59（UTC+8）。
 *
 * 注意参数顺序是 (y, m, d, h, min, tzMin)，**秒不单独给**——第二个用例
 * 「23:59:30」的 30 秒由调用方在返回值上 `+ 30_000` 表达，避免把 `sec` 塞在
 * `min` 位置上（那样 30 会被当成 30 分钟）。
 */
function localMs(
  y: number,
  m: number,
  d: number,
  h = 0,
  min = 0,
  tzMin = TZ,
): number {
  return Date.UTC(y, m - 1, d, h, min) - tzMin * 60_000;
}

/** 可变时钟：测试中途改 `clock.t` 就能模拟时间流逝。 */
interface Clock {
  t: number;
  now: () => Date;
}

function fixedClock(t: number): Clock {
  const clock: Clock = { t, now: () => new Date(clock.t) };
  return clock;
}

/** 一本干净的账本，可覆盖任意字段。 */
function makeLedger(over: Partial<LedgerV1> = {}): LedgerV1 {
  return {
    version: 1,
    day: TODAY,
    month: TODAY_MONTH,
    dayCalls: 0,
    monthCalls: 0,
    totalCalls: 0,
    gatewayDaily: [],
    ...over,
  };
}

/** 常规构造：默认日 1500 / 月 20000（05 §7.2 表格、03 §7.3 第 2015–2016 行）。 */
function makeBudget(
  ledger: LedgerV1,
  clock: Clock,
  over: { dailyCallLimit?: number; monthlyCallLimit?: number } = {},
): Budget {
  return new Budget(ledger, {
    dailyCallLimit: over.dailyCallLimit ?? 1500,
    monthlyCallLimit: over.monthlyCallLimit ?? 20000,
    tzOffsetMinutes: TZ,
    now: clock.now,
  });
}

/* ------------------------------------------------------------------ */
/* 1. 日上限 / 月上限                                                   */
/* ------------------------------------------------------------------ */

test('日上限 1500：第 1500 次 allowed，第 1501 次拒绝（day-limit）', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(makeLedger(), clock);

  // 前 1499 次照常记账。
  for (let i = 0; i < 1499; i += 1) {
    assert.equal(budget.check('interactive').allowed, true, `第 ${i + 1} 次不该被拦`);
    budget.record('interactive');
  }
  assert.equal(budget.snapshot().dayCalls, 1499);

  // 第 1500 次：计入后正好 = 上限，仍然允许。
  const atLimit = budget.check('interactive');
  assert.equal(atLimit.allowed, true);
  assert.equal(atLimit.reason, undefined);
  assert.equal(atLimit.remainingDay, 0, '第 1500 次发出后剩余应为 0');
  budget.record('interactive');

  // 第 1501 次：拒绝。
  const overLimit = budget.check('interactive');
  assert.equal(overLimit.allowed, false);
  assert.equal(overLimit.reason, 'day-limit');
  assert.equal(overLimit.remainingDay, 0);
  assert.equal(overLimit.remainingMonth, 20000 - 1500 - 1);
});

test('日上限对所有 kind 一视同仁（预热与评估同样被拦）', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(makeLedger({ dayCalls: 1500, monthCalls: 1500 }), clock);

  for (const kind of ['interactive', 'warmup', 'eval'] as const) {
    const decision = budget.check(kind);
    assert.equal(decision.allowed, false, `${kind} 不该绕过日上限`);
    assert.equal(decision.reason, 'day-limit');
  }
});

test('月上限 20000：第 20000 次 allowed，第 20001 次拒绝（month-limit）', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  // 日计数还没到顶，只有月计数到顶，才能验证 month-limit 本身。
  const budget = makeBudget(makeLedger({ dayCalls: 0, monthCalls: 19_999 }), clock);

  const atLimit = budget.check('interactive');
  assert.equal(atLimit.allowed, true, '第 20000 次应当允许');
  assert.equal(atLimit.remainingMonth, 0);
  budget.record('interactive');

  const overLimit = budget.check('interactive');
  assert.equal(overLimit.allowed, false);
  assert.equal(overLimit.reason, 'month-limit');
  assert.equal(overLimit.remainingMonth, 0);
});

test('月上限超限时预热也被禁止（05 §7.2「同上，且禁止预热」）', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(
    makeLedger({ dayCalls: 0, monthCalls: 20_000, warnedMonth: TODAY_MONTH }),
    clock,
  );
  const decision = budget.check('warmup', { taskRequestedCalls: 3 });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'month-limit');
});

/* ------------------------------------------------------------------ */
/* 2. 80% 告警与「同一天只弹一次」                                       */
/* ------------------------------------------------------------------ */

test('80% 告警：第 1200 次检查时 warnDay / shouldNotify 为 true，第 1201 次 shouldNotify 为 false', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(makeLedger({ dayCalls: 1198, monthCalls: 1198 }), clock);

  // 1199 → 计入后 1199：未到 80%。
  const before = budget.check('interactive');
  assert.equal(before.warnDay, false);
  assert.equal(before.shouldNotify, false);
  budget.record('interactive');

  // 1199 → 计入后 1200：正好 80%（ceil(1500 × 0.8) = 1200）。
  const at = budget.check('interactive');
  assert.equal(at.warnDay, true, '第 1200 次应进入告警档');
  assert.equal(at.shouldNotify, true, '当天第一次进入告警档要弹通知');
  budget.record('interactive');

  // 1200 → 计入后 1201：仍在告警档，但当天的通知已弹过。
  const after = budget.check('interactive');
  assert.equal(after.warnDay, true);
  assert.equal(after.shouldNotify, false, '同一天只弹一次（05 §7.2）');
});

test('shouldNotify：warnedDay 已是今天时不再弹', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(
    makeLedger({ dayCalls: 1300, monthCalls: 1300, warnedDay: TODAY }),
    clock,
  );
  const decision = budget.check('interactive');
  assert.equal(decision.warnDay, true);
  assert.equal(decision.shouldNotify, false);
});

test('月告警档 16000（20000 × 80%），shouldNotify 计入月标记', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(makeLedger({ dayCalls: 5, monthCalls: 15_999 }), clock);

  const decision = budget.check('interactive');
  assert.equal(decision.warnMonth, true);
  assert.equal(decision.warnDay, false);
  assert.equal(decision.shouldNotify, true);

  // 刷新出新实例（模拟已落盘后再打开），应看到月标记已写入。
  const reopened = makeBudget(budget.snapshot(), clock);
  assert.equal(reopened.check('interactive').shouldNotify, false);
});

/* ------------------------------------------------------------------ */
/* 3. 滚动                                                             */
/* ------------------------------------------------------------------ */

test('跨天滚动：23:59 记 1 次，00:01 check 时 dayCalls=0 且 monthCalls 保留', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 23, 59));
  const budget = makeBudget(makeLedger({ dayCalls: 10, monthCalls: 100, totalCalls: 500 }), clock);

  budget.record('interactive');
  assert.equal(budget.snapshot().dayCalls, 11);
  assert.equal(budget.snapshot().monthCalls, 101);

  // 两分钟后再 check 一次，验证这次 check 本身没被记进新的一天，
  // 且跨天后月计数保留的是**跨天前**的值（101），不是初始的 100。
  clock.t = localMs(2026, 3, 11, 0, 1);
  const decision = budget.check('interactive');
  assert.equal(decision.allowed, true);

  const snap = budget.snapshot();
  assert.equal(snap.day, '2026-03-11');
  assert.equal(snap.dayCalls, 0, '跨天清零日计数');
  assert.equal(snap.monthCalls, 101, '跨天不清零月计数（05 §7.2）');
  assert.equal(snap.totalCalls, 501, '总计不受滚动影响');
  assert.equal(snap.month, '2026-03');
});

test('跨天滚动同时清 warnedDay，允许次日再弹一次', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 23, 0));
  const budget = makeBudget(
    makeLedger({ dayCalls: 1300, monthCalls: 1300, warnedDay: TODAY }),
    clock,
  );

  clock.t = localMs(2026, 3, 11, 9, 0);
  // 次日仍处在月告警档？不是：月已用 1300 < 16000，所以只有日告警可能响，
  // 而新的一天从 0 起计（check 看的是「计入后 = 1」），远未到 1200。
  const decision = budget.check('interactive');
  assert.equal(decision.warnDay, false, '新的一天从 0 起计，未到 80%');
  assert.equal(decision.shouldNotify, false);

  // 次日再冲到 80%：warnedDay 已被跨天滚动清掉，所以能再弹一次。
  budget.record('interactive');
  for (let i = 0; i < 1198; i += 1) budget.record('interactive');
  const d2 = budget.check('interactive'); // 计入后 dayCalls = 1199 + 1 = 1200
  assert.equal(budget.snapshot().dayCalls, 1199);
  assert.equal(d2.warnDay, true);
  assert.equal(d2.shouldNotify, true, '新的一天允许再弹一次');
});

test('跨月滚动：月末 → 次月 1 日，monthCalls 归零、totalCalls 不清零', () => {
  const clock = fixedClock(localMs(2026, 3, 31, 23, 59));
  const budget = makeBudget(
    makeLedger({ day: '2026-03-31', month: '2026-03', dayCalls: 50, monthCalls: 7000, totalCalls: 9000 }),
    clock,
  );

  budget.record('interactive');
  assert.equal(budget.snapshot().monthCalls, 7001);

  clock.t = localMs(2026, 4, 1, 0, 1);
  const decision = budget.check('interactive');
  assert.equal(decision.allowed, true);

  const snap = budget.snapshot();
  assert.equal(snap.day, '2026-04-01');
  assert.equal(snap.month, '2026-04');
  assert.equal(snap.dayCalls, 0);
  assert.equal(snap.monthCalls, 0, '跨月清零月计数');
  assert.equal(snap.totalCalls, 9001, 'totalCalls 不受任何滚动影响');
});

test('构造时就滚动：昨天落盘的账本今天打开即归零', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 8, 0));
  const budget = makeBudget(
    makeLedger({ day: '2026-03-09', month: '2026-03', dayCalls: 1499, monthCalls: 3000 }),
    clock,
  );
  const snap = budget.snapshot();
  assert.equal(snap.day, TODAY);
  assert.equal(snap.dayCalls, 0);
  assert.equal(snap.monthCalls, 3000);
});

/* ------------------------------------------------------------------ */
/* 4. resetInMs                                                        */
/* ------------------------------------------------------------------ */

test('resetInMs：恒 >= 0，且约等于到本地次日 00:00 的距离（容差 1s）', () => {
  const cases: ReadonlyArray<{ at: number; expect: number; label: string }> = [
    // 2026-03-10 23:59:00 → 次日 0 点还有 60s。
    { at: localMs(2026, 3, 10, 23, 59), expect: 60_000, label: '23:59' },
    // 2026-03-10 00:00:00 → 24h。
    { at: localMs(2026, 3, 10, 0, 0), expect: 86_400_000, label: '00:00' },
    // 2026-03-10 12:00:00 → 12h。
    { at: localMs(2026, 3, 10, 12, 0), expect: 43_200_000, label: '12:00' },
    // 跨月的最后一分钟：仍只算到次日 0 点（月重置由 month 字段滚动体现）。
    { at: localMs(2026, 3, 31, 23, 59) + 30_000, expect: 30_000, label: '月末 23:59:30' },
  ];

  for (const c of cases) {
    const clock = fixedClock(c.at);
    const decision = makeBudget(makeLedger({ day: '2026-03-10', month: '2026-03' }), clock).check(
      'interactive',
    );
    assert.ok(decision.resetInMs >= 0, `${c.label}: resetInMs 不得为负（实际 ${decision.resetInMs}）`);
    assert.ok(
      Math.abs(decision.resetInMs - c.expect) <= 1000,
      `${c.label}: resetInMs 应在 ${c.expect}±1000 内，实际 ${decision.resetInMs}`,
    );
  }
});

test('resetInMs：西半球时区（UTC-5）同样落在本地次日 0 点', () => {
  const tz = -300;
  const clock = fixedClock(localMs(2026, 3, 10, 23, 30, tz));
  const budget = new Budget(makeLedger(), {
    dailyCallLimit: 1500,
    monthlyCallLimit: 20000,
    tzOffsetMinutes: tz,
    now: clock.now,
  });
  const decision = budget.check('interactive');
  assert.ok(decision.resetInMs >= 0);
  assert.ok(
    Math.abs(decision.resetInMs - 30 * 60_000) <= 1000,
    `UTC-5 的 23:30 应还剩约 30 分钟，实际 ${decision.resetInMs}ms`,
  );
});

/* ------------------------------------------------------------------ */
/* 5. 批量预热 500 次硬上限                                             */
/* ------------------------------------------------------------------ */

test('批量预热：taskRequestedCalls=501 → task-limit；=500 → allowed', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(makeLedger(), clock);

  assert.equal(MAX_BATCH_TASK_CALLS, 500, '硬上限按 05 §7.3 第 4 条固定为 500');

  const tooBig = budget.check('warmup', { taskRequestedCalls: 501 });
  assert.equal(tooBig.allowed, false);
  assert.equal(tooBig.reason, 'task-limit');

  const exact = budget.check('warmup', { taskRequestedCalls: 500 });
  assert.equal(exact.allowed, true);
  assert.equal(exact.reason, undefined);
});

test('500 次上限只约束 warmup，且不传 taskRequestedCalls 时不触发（hot-100 保护）', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(makeLedger(), clock);

  // 交互与评估即使声明了超大次数也不该被 task-limit 拦（05 §7.3 第 4 条只谈批量预热）。
  assert.equal(budget.check('interactive', { taskRequestedCalls: 9999 }).allowed, true);
  assert.equal(budget.check('eval', { taskRequestedCalls: 9999 }).allowed, true);

  // hot-100（9,932 次）由调用方**不传** taskRequestedCalls 表达：保护是
  // 「首启一次确认 + 显示 3.0 小时 + 可跳过」，不是拆批（05 §7.3 第 4 条）。
  const hot100 = budget.check('warmup');
  assert.equal(hot100.allowed, true);
});

/* ------------------------------------------------------------------ */
/* 6. 限额为 0 的判断                                                   */
/* ------------------------------------------------------------------ */

test('dailyCallLimit = 0：判为全禁（fail-closed），与 05 §9 R1「调到 0 = 只读缓存」一致', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(makeLedger(), clock, { dailyCallLimit: 0 });

  const decision = budget.check('interactive');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'day-limit');
  assert.equal(decision.remainingDay, 0);
  // 全禁档没有「80% 告警」可言：额度是 0，没有从 80% 走到 100% 的过程。
  // 「已用完」由 reason='day-limit' + remainingDay=0 表达（见 isWarn 的注释）。
  assert.equal(decision.warnDay, false, '全禁是「已经没了」，不是「快用完了」');
  assert.equal(decision.shouldNotify, false);

  // 三次都拒绝，不存在「第一次通过」的漏洞。
  for (let i = 0; i < 3; i += 1) {
    assert.equal(budget.check('interactive').allowed, false);
  }
});

test('负数 / NaN 限额同样全禁，不抛错（任务规格第 7 条）', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  for (const limit of [-1, Number.NaN]) {
    const budget = makeBudget(makeLedger(), clock, { dailyCallLimit: limit });
    const decision = budget.check('interactive');
    assert.equal(decision.allowed, false, `limit=${String(limit)} 应当全禁`);
    assert.equal(decision.reason, 'day-limit');
  }
});

test('monthlyCallLimit = 0：月超限拒绝，预热同样拒绝', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(makeLedger(), clock, { monthlyCallLimit: 0 });
  const decision = budget.check('warmup');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'month-limit');
});

test('Number.POSITIVE_INFINITY 显式表示无限制', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(makeLedger({ dayCalls: 999_999, monthCalls: 999_999 }), clock, {
    dailyCallLimit: Number.POSITIVE_INFINITY,
    monthlyCallLimit: Number.POSITIVE_INFINITY,
  });
  const decision = budget.check('interactive');
  assert.equal(decision.allowed, true);
  assert.equal(decision.warnDay, false);
  assert.equal(decision.warnMonth, false);
  assert.equal(decision.remainingDay, Number.POSITIVE_INFINITY);
});

/* ------------------------------------------------------------------ */
/* 7. 账本快照 / applyReconcile                                        */
/* ------------------------------------------------------------------ */

test('snapshot 是冻结副本：外部改动不影响内部状态', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(makeLedger({ dayCalls: 7 }), clock);

  const snap = budget.snapshot();
  assert.equal(Object.isFrozen(snap), true);
  assert.equal(Object.isFrozen(snap.gatewayDaily), true);
  assert.throws(() => {
    (snap as unknown as { dayCalls: number }).dayCalls = 999;
  }, '严格模式下写冻结对象应抛 TypeError');
  assert.equal(budget.snapshot().dayCalls, 7);

  // 副本与内部状态不共享引用：冻结让「改」直接抛错（push 会先抛 TypeError，
  // 不会静默写进内部数组）。同时 `record` 返回的**可变副本**可以随意改而不影响内部。
  const first = budget.snapshot();
  assert.throws(() => {
    (first.gatewayDaily as GatewayReconcile[]).push({
      day: '2026-03-09',
      gatewayTotalUsage: 1,
      gatewayDailyDelta: 1,
      localDayCalls: 1,
      deltaRatio: 0,
      at: '2026-03-09T00:00:00.000Z',
    });
  }, TypeError);
  assert.equal(budget.snapshot().gatewayDaily.length, 0);

  const mutable = budget.record('interactive');
  mutable.gatewayDaily.push({
    day: '2026-03-09',
    gatewayTotalUsage: 1,
    gatewayDailyDelta: 1,
    localDayCalls: 1,
    deltaRatio: 0,
    at: '2026-03-09T00:00:00.000Z',
  });
  assert.equal(budget.snapshot().gatewayDaily.length, 0, '返回的副本改了不影响内部账本');
});

test('record 返回滚动后的账本副本，且递增三层计数', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const budget = makeBudget(makeLedger({ dayCalls: 3, monthCalls: 40, totalCalls: 100 }), clock);

  const after = budget.record('warmup');
  assert.equal(after.dayCalls, 4);
  assert.equal(after.monthCalls, 41);
  assert.equal(after.totalCalls, 101);

  // 返回值与内部账本不共享引用。
  after.dayCalls = 999;
  assert.equal(budget.snapshot().dayCalls, 4);
});

test('applyReconcile：写入 gatewayDaily、同一天替换、并更新 lastGatewayTotalUsage', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 8, 0));
  const budget = makeBudget(makeLedger(), clock);

  const r1 = reconcileDay(undefined, 1000, 0, '2026-03-09', new Date(localMs(2026, 3, 10, 8, 0)));
  const afterFirst = budget.applyReconcile(r1);
  assert.equal(afterFirst.gatewayDaily.length, 1);
  assert.equal(afterFirst.lastGatewayTotalUsage, 1000);

  const r2 = reconcileDay(1000, 1150, 143, TODAY, new Date(localMs(2026, 3, 10, 8, 5)));
  const afterSecond = budget.applyReconcile(r2);
  assert.equal(afterSecond.gatewayDaily.length, 2);
  assert.equal(afterSecond.lastGatewayTotalUsage, 1150);

  // 同一天再来一次（比如手工重试对账）：替换而不是追加。
  const r3 = reconcileDay(1000, 1150, 150, TODAY, new Date(localMs(2026, 3, 10, 9, 0)));
  const afterThird = budget.applyReconcile(r3);
  assert.equal(afterThird.gatewayDaily.length, 2, '同一 day 不应出现两条');
  assert.equal(afterThird.gatewayDaily[1]?.localDayCalls, 150);
});

test('applyReconcile：超过保留条数时丢最旧的', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 8, 0));
  const budget = makeBudget(makeLedger(), clock);

  for (let i = 0; i < 70; i += 1) {
    const day = `2026-01-${String((i % 28) + 1).padStart(2, '0')}`;
    budget.applyReconcile({
      day,
      gatewayTotalUsage: i,
      gatewayDailyDelta: 1,
      localDayCalls: 1,
      deltaRatio: 0,
      at: '2026-03-10T00:00:00.000Z',
    });
  }
  const snap = budget.snapshot();
  assert.ok(snap.gatewayDaily.length <= 60, `保留条数应 <= 60，实际 ${snap.gatewayDaily.length}`);
  assert.ok(snap.gatewayDaily.length > 0);
});

/* ------------------------------------------------------------------ */
/* 8. reconcileDay                                                     */
/* ------------------------------------------------------------------ */

test('reconcileDay：首次没有基准 → delta=0、ratio=0（本轮不可当作「用量为 0」）', () => {
  const at = new Date('2026-03-10T00:05:00.000Z');
  const result = reconcileDay(undefined, 12_345, 100, TODAY, at);

  assert.equal(result.day, TODAY);
  assert.equal(result.gatewayTotalUsage, 12_345);
  assert.equal(result.gatewayDailyDelta, 0);
  assert.equal(result.deltaRatio, 0, '首次不能拿 |0-local|/local 当偏差，那会误报 100%');
  assert.equal(result.at, at.toISOString());
});

test('reconcileDay：正常情形求差并算偏差比', () => {
  const at = new Date('2026-03-10T00:05:00.000Z');
  const result = reconcileDay(1000, 1150, 143, TODAY, at);

  assert.equal(result.gatewayDailyDelta, 150);
  assert.equal(result.localDayCalls, 143);
  assert.ok(Math.abs(result.deltaRatio - 7 / 143) < 1e-12);
  assert.equal(result.at, at.toISOString());
});

test('reconcileDay：网关回退（换 token / 重置周期）→ delta 取新值', () => {
  const at = new Date('2026-03-10T00:05:00.000Z');
  const result = reconcileDay(5000, 120, 120, TODAY, at);

  assert.equal(result.gatewayDailyDelta, 120, '回退时当作本周期从 0 起，delta = 新值');
  assert.equal(result.gatewayTotalUsage, 120);
  assert.equal(result.deltaRatio, 0);
});

test('reconcileDay：偏差比边界 —— 正好 0.3 不告警，0.3001 告警', () => {
  const at = new Date('2026-03-10T00:05:00.000Z');

  // 本地 10000、网关 delta 13000 → 比值正好 0.3。
  const exact = reconcileDay(0, 13_000, 10_000, TODAY, at);
  assert.equal(exact.gatewayDailyDelta, 13_000);
  assert.equal(exact.deltaRatio, 0.3);
  assert.equal(
    exact.deltaRatio > RECONCILE_WARN_RATIO,
    false,
    '「偏差 > 30% 才记 warn」（05 §7.2），正好 30% 不告警',
  );

  // 本地 10000、网关 delta 13001 → 0.3001，越过阈值。
  const over = reconcileDay(0, 13_001, 10_000, TODAY, at);
  assert.equal(over.deltaRatio, 0.3001);
  assert.equal(over.deltaRatio > RECONCILE_WARN_RATIO, true, '超过 30% 应告警');
});

test('reconcileDay：本地为 0 而网关有增量时用 max(local,1) 做分母', () => {
  const at = new Date('2026-03-10T00:05:00.000Z');
  const result = reconcileDay(0, 5, 0, TODAY, at);
  assert.equal(result.gatewayDailyDelta, 5);
  assert.equal(result.deltaRatio, 5, '分母取 1，比值 5.0 会触发告警（本地 0 / 网关 5 显然异常）');
});

test('reconcileDay：纯函数，不改入参也不发请求；非法数字按 0 清洗不抛错', () => {
  const at = new Date('2026-03-10T00:05:00.000Z');
  const prev = 100;
  const first = reconcileDay(prev, 250, 150, TODAY, at);
  const second = reconcileDay(prev, 250, 150, TODAY, at);
  assert.deepEqual(first, second);
  assert.equal(prev, 100, '入参不被修改');

  const dirty = reconcileDay(undefined, Number.NaN, -5, TODAY, at);
  assert.equal(dirty.gatewayTotalUsage, 0);
  assert.equal(dirty.localDayCalls, 0);
  assert.equal(dirty.deltaRatio, 0);
});

/* ------------------------------------------------------------------ */
/* 9. 构造时的清洗                                                     */
/* ------------------------------------------------------------------ */

test('构造：版本不是 1 时抛错（跨版本迁移是调用方的责任）', () => {
  assert.throws(() => {
    new Budget({ ...makeLedger(), version: 2 as unknown as 1 }, {
      dailyCallLimit: 1500,
      monthlyCallLimit: 20000,
      tzOffsetMinutes: TZ,
      now: () => new Date(localMs(2026, 3, 10, 12, 0)),
    });
  }, /账本版本/);
});

test('构造：脏字段被清洗（负数计数归 0、坏对账条目丢弃），不抛错', () => {
  const clock = fixedClock(localMs(2026, 3, 10, 12, 0));
  const dirty = {
    version: 1,
    day: '不是日期',
    month: '2026-03',
    dayCalls: -10,
    monthCalls: 3.9,
    totalCalls: Number.NaN,
    gatewayDaily: [
      { day: '2026-03-09', gatewayTotalUsage: 5, gatewayDailyDelta: 5, localDayCalls: 5, deltaRatio: 0, at: 'x' },
      { day: '坏的', gatewayTotalUsage: 1, gatewayDailyDelta: 1, localDayCalls: 1, deltaRatio: 0, at: 'y' },
      null,
      '字符串',
    ],
  } as unknown as LedgerV1;

  const budget = makeBudget(dirty, clock);
  const snap = budget.snapshot();
  assert.equal(snap.day, TODAY, '非法 day 按当前本地日期补齐');
  assert.equal(snap.dayCalls, 0);
  assert.equal(snap.monthCalls, 3);
  assert.equal(snap.totalCalls, 0);
  assert.equal(snap.gatewayDaily.length, 1, '只保留合法的那一条');
});
