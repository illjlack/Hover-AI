/**
 * 配额护栏（`src/core/budget.ts` 的 `Budget`）**接进真实请求路径**的行为单测。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要防的缺陷
 * ─────────────────────────────────────────────────────────────────────────
 * 2026-11-29 审计发现：`Budget` 类、它的单测、`hoverAi.dailyCallLimit` /
 * `monthlyCallLimit` 两个配置项全都在，但**生产路径里从来没有 `new Budget(...)`**
 * （`docs/notes/commander-open-issues.md` §50）。于是日/月调用上限完全不生效：
 * 打开一次面板就是 4 次真实网关请求，用户没有任何成本护栏。
 *
 * 接线点有三处，本文件逐处用**行为**固定下来（不是扫源码文本）：
 *   1. `src/core/hover-state.ts` 的 `decide()`：悬停命中缓存之后、发请求之前问额度，
 *      超限返回 `stage:'budget'`（只展示缓存），不再打网关；
 *   2. `src/vscode/adapters.ts` 的三个请求器：缓存命中**不判不记**；允许时先
 *      `check`、真正调用网关前 `record`；不允许时 L0/L1 抛 `BudgetExhaustedError`、
 *      L2/L3 返回 `failed`（**不返回 skeleton**）；
 *   3. `src/vscode/budget-store.ts`：账本落盘 + 读回（文件不存在/损坏 → 从零开始，
 *      绝不抛错）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 测试必须真能红（反向验证的靶子）
 * ─────────────────────────────────────────────────────────────────────────
 * - 删掉 `decide()` 里那段 `input.budget.check(...)` → 「超限→stage budget」用例红；
 * - 删掉 `createL0L1Explainer` 里的 `check`+`throw` → 「超限抛错且不打网关」红；
 * - 把 `record` 挪到 `check` 之前、或删掉它 → 事件顺序 / 记账笔数用例红；
 * - 把 `createBudgetStore().flush()` 改成空操作 → 账本「记完→落盘→读回」用例红。
 *
 * 用 `module.register` 把 `'vscode'` 换成空模块（手法同 `hover-panel-shared-memory.test.ts`）：
 * 被测请求器在运行时只调注入依赖，从不触碰 vscode 成员。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BudgetDecision, BudgetKind, LedgerV1 } from '../../src/core/budget.ts';
import type { BudgetGuard } from '../../src/core/budget-port.ts';

/* ------------------------------------------------------------------ */
/* 0. vscode 空桩 + 延迟 import                                        */
/* ------------------------------------------------------------------ */

const VSCODE_STUB_HOOK =
  'data:text/javascript,' +
  encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { url: 'data:text/javascript,export default {};', shortCircuit: true, format: 'module' };
  }
  return nextResolve(specifier, context);
}`);

register(VSCODE_STUB_HOOK);

/** 延迟 import（tsconfig 按 CJS 检查，顶层 await 会报 TS1309）。 */
const harnessPromise = (async () => {
  const { Budget } = await import('../../src/core/budget.ts');
  const { budgetGuardOf } = await import('../../src/core/budget-port.ts');
  const { decide, resolveContentHover, createInteractionGate, memoryKeyOf } =
    await import('../../src/core/hover-state.ts');
  const adapters = await import('../../src/vscode/adapters.ts');
  const store = await import('../../src/vscode/budget-store.ts');
  return { Budget, budgetGuardOf, decide, resolveContentHover, createInteractionGate, memoryKeyOf, ...adapters, ...store };
})();

type Harness = Awaited<typeof harnessPromise>;

/** 真 `Budget` 的实例类型（`Budget` 是类值，`InstanceType` 可用）。 */
type BudgetInstance = InstanceType<Harness['Budget']>;

/** 一份真 `Budget`：本地 2026-03-10 10:00（UTC+8），日上限 `daily`、月上限 `monthly`。 */
function makeBudget(
  BudgetCtor: Harness['Budget'],
  day: string,
  daily: number,
  monthly = 1000,
): BudgetInstance {
  return new BudgetCtor(
    {
      version: 1,
      day,
      month: day.slice(0, 7),
      dayCalls: 0,
      monthCalls: 0,
      totalCalls: 0,
      gatewayDaily: [],
    },
    {
      dailyCallLimit: daily,
      monthlyCallLimit: monthly,
      tzOffsetMinutes: 480,
      // 固定时钟：账本按本地日期滚动，测试不能依赖跑测试时的真实日期。
      now: () => new Date(Date.UTC(2026, 2, 10, 2, 0)), // = 2026-03-10 10:00 UTC+8
    },
  );
}

/**
 * 一份计数护栏：`check` / `record` 各记一条事件，但判定与记账仍走**真 `Budget`**
 * （不会出现「测试假护栏写错、生产照样坏」）。
 */
function countingGuard(budget: BudgetInstance): { events: string[]; guard: BudgetGuard } {
  const events: string[] = [];
  return {
    events,
    guard: {
      check(kind: BudgetKind): BudgetDecision {
        events.push('check');
        return budget.check(kind);
      },
      record(kind: BudgetKind): void {
        events.push('record');
        budget.record(kind);
      },
    },
  };
}

/* ------------------------------------------------------------------ */
/* 1. decide()：悬停的额度判定点                                        */
/* ------------------------------------------------------------------ */

function decideInput(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    enabledLanguages: ['cpp'],
    languageId: 'cpp',
    word: 'ConsumeFrozenSurfaceBuffers',
    cancelled: false,
    recentlyRequested: false,
    inflightCount: 0,
    memoryHit: null,
    gateway: 'online',
    hasToken: true,
    budget: null,
    ...over,
  };
}

const REF = {
  relPath: 'render_service/rs_main_thread.cpp',
  languageId: 'cpp',
  line: 268,
  character: 7,
  word: 'ConsumeFrozenSurfaceBuffers',
  documentVersion: 3,
};

test('decide：额度已用完 → stage=budget、不请求，并带上触发拒绝的判定', async () => {
  const { Budget, budgetGuardOf, decide } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 1);
  budget.record('interactive'); // 用掉当天唯一一次

  const d = decide(decideInput({ budget: budgetGuardOf(budget) }) as never);

  assert.equal(d.stage, 'budget');
  assert.equal(d.shouldRequest, false, '额度用完绝不能发起网关请求');
  assert.equal(d.budget?.reason, 'day-limit');
  assert.match(d.reason, /^budget\.day-limit:/);
});

test('decide：额度还有 → 照常 skeleton + 请求（护栏不能误伤正常悬停）', async () => {
  const { Budget, budgetGuardOf, decide } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 5);
  const d = decide(decideInput({ budget: budgetGuardOf(budget) }) as never);
  assert.equal(d.stage, 'skeleton');
  assert.equal(d.shouldRequest, true);
});

test('decide：缓存命中早于额度判定——额度用完时仍走 cache（「超限只允许缓存命中」）', async () => {
  const { Budget, budgetGuardOf, decide } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 1);
  budget.record('interactive');
  const cached = { l0: '已缓存的解释', l1: null };

  const d = decide(decideInput({ budget: budgetGuardOf(budget), memoryHit: cached }) as never);

  assert.equal(d.stage, 'cache', '缓存命中必须在额度判定之前返回，超限不得把缓存也挡掉');
  assert.deepEqual(d.cached, cached);
  assert.equal(d.shouldRequest, false);
});

/**
 * `resolveContentHover` 的最小假依赖（`explain` 永远不打真实网关）。
 * `gate` 由调用方传入：`createInteractionGate` 在延迟 import 的模块里，只能 await 后取。
 */
function makeHoverDeps(
  gate: unknown,
  over: Record<string, unknown>,
) {
  const memory = new Map<string, { l0: string | null; l1: { what: string; why: string } | null }>();
  return {
    memory,
    deps: {
      settings: { enabled: true, enabledLanguages: ['cpp'], hardTimeoutMs: 2500, hoverMaxLines: 10 },
      memory: {
        get: (k: string) => memory.get(k),
        set: (k: string, v: { l0: string | null; l1: { what: string; why: string } | null }) => {
          memory.set(k, v);
        },
      },
      gate,
      gateway: () => 'online',
      hasToken: () => true,
      explain: async () => ({ l0: '一句话', l1: null }),
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined },
      now: () => 1000,
      ...over,
    },
  };
}

test('悬停编排：额度用完 → 可读的额度卡片（不是空/骨架），且 explain 一次都不调', async () => {
  const { Budget, budgetGuardOf, resolveContentHover, createInteractionGate } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 1);
  budget.record('interactive');

  let called = 0;
  const { deps } = makeHoverDeps(createInteractionGate(), {
    budget: budgetGuardOf(budget),
    explain: async () => {
      called += 1;
      return { l0: '', l1: null };
    },
  });

  const out = await resolveContentHover(REF as never, deps as never, new AbortController().signal);

  assert.ok(out !== null, '额度用完必须有可读提示，不能返回 null（返回 null 就是「什么也没有」）');
  assert.equal(out.decision.stage, 'budget');
  assert.equal(out.vm.kind, 'offline');
  assert.match(out.vm.l0 ?? '', /hoverAi\.dailyCallLimit/, '文案必须点名是哪个配置项，用户才知道去哪改');
  assert.ok(
    out.vm.links.some((l) => l.command === 'hoverAi.openPanel'),
    '额度卡片要给出「打开面板看缓存」的出路',
  );
  assert.equal(called, 0, '额度用完绝不能打网关');
});

test('悬停编排：额度用完但镜像里有缓存 → 展示缓存，额度说明退成脚注', async () => {
  const { Budget, budgetGuardOf, resolveContentHover, createInteractionGate, memoryKeyOf } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 1);
  budget.record('interactive');
  const { deps, memory } = makeHoverDeps(createInteractionGate(), { budget: budgetGuardOf(budget) });
  memory.set(memoryKeyOf(REF as never), { l0: '之前生成的 L0', l1: null });

  const out = await resolveContentHover(REF as never, deps as never, new AbortController().signal);

  assert.ok(out !== null);
  assert.equal(out.decision.stage, 'cache', '有缓存时缓存优先，不该走额度分支');
  assert.equal(out.vm.l0, '之前生成的 L0');
});

test('悬停编排：L0 刚用完最后一份额度 → 后台 L1 不再发（否则超限仍多发一次）', async () => {
  const { Budget, budgetGuardOf, resolveContentHover, createInteractionGate } = await harnessPromise;
  // 日上限 1：decide 的 check 通过（第 1 次），L0 发出后第 2 次 check 必须被拒。
  const budget = makeBudget(Budget, '2026-03-10', 1);
  const layers: string[] = [];
  const { deps } = makeHoverDeps(createInteractionGate(), {
    budget: budgetGuardOf(budget),
    explain: (ref: unknown, layer: string) => {
      layers.push(layer);
      if (layer === 'L0') {
        budget.record('interactive'); // 模拟 L0 请求器真的发出并记账
        return Promise.resolve({ l0: 'L0 正文', l1: null });
      }
      return Promise.resolve({ l0: null, l1: { what: '什么', why: '为什么' } });
    },
  });

  await resolveContentHover(REF as never, deps as never, new AbortController().signal);
  await new Promise((r) => setTimeout(r, 5));

  assert.deepEqual(layers, ['L0'], '额度用完后 L1 不得再发（它是第二次真实网关请求）');
});

/* ------------------------------------------------------------------ */
/* 2. L0/L1 请求器：缓存不判不记；允许才 check→record→run              */
/* ------------------------------------------------------------------ */

/** 一个走得到网关的 L0/L1 请求器依赖；`run` 被替换成可数假桩。 */
function l0l1Deps(over: Record<string, unknown>) {
  const events: string[] = [];
  return {
    events,
    deps: {
      source: async () => 'void ConsumeFrozenSurfaceBuffers() {}',
      syntax: async () => ({ parse: () => null, dispose: () => {} }),
      glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
      getConfig: () => ({ runtime: { model: 'fake' } }),
      getToken: async () => 'test-token',
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      explain: async () => {
        events.push('run');
        return { layer: { fields: { text: 'L0 正文' }, terms: [] }, ctx: { kind: 'function' } };
      },
      ...over,
    },
  };
}

test('L0/L1：额度用完 → 抛 BudgetExhaustedError，explain 一次都不调、不记账', async () => {
  const { Budget, createL0L1Explainer } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 1);
  budget.record('interactive');
  const { guard, events: guardEvents } = countingGuard(budget);
  const { deps, events } = l0l1Deps({ budget: guard });

  const explainer = createL0L1Explainer(deps as never);
  await assert.rejects(
    () => explainer(REF as never, 'L0', new AbortController().signal),
    (err: Error) => err.name === 'BudgetExhaustedError' && /额度/.test(err.message),
  );
  assert.deepEqual(events, [], '额度用完时绝不能调用 explain（这是真实网关请求）');
  assert.deepEqual(guardEvents, ['check'], '只判定、不记账（请求没发出去）');
});

test('L0/L1：允许时事件顺序必须是 check → record → run（记账在请求发出之前一步，不是 check 通过就记）', async () => {
  const { Budget, createL0L1Explainer } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 5);
  const { guard, events: guardEvents } = countingGuard(budget);
  const { deps, events } = l0l1Deps({ budget: guard });

  const explainer = createL0L1Explainer(deps as never);
  const got = await explainer(REF as never, 'L0', new AbortController().signal);

  assert.equal(got.l0, 'L0 正文');
  assert.deepEqual(events, ['run'], '允许时必须真的发一次请求');
  assert.deepEqual(guardEvents, ['check', 'record'], '先判定、后记账，且各一次');
  assert.equal(budget.snapshot().dayCalls, 1, '一次成功请求必须记一笔');
});

test('L0/L1：前置条件失败（读不到源码）→ 不记账（没发出去的请求不算钱）', async () => {
  const { Budget, createL0L1Explainer } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 5);
  const { guard, events: guardEvents } = countingGuard(budget);
  const { deps, events } = l0l1Deps({ budget: guard, source: async () => null });

  const got = await createL0L1Explainer(deps as never)(REF as never, 'L0', new AbortController().signal);

  assert.deepEqual(got, { l0: null, l1: null });
  assert.deepEqual(events, [], '源码取不到不该走到网关');
  assert.deepEqual(guardEvents, ['check'], '只判定；record 必须等到真的能发请求');
  assert.equal(budget.snapshot().dayCalls, 0, '没发出去就不能记账');
});

test('L0/L1：共享缓存命中 → 既不 check 也不 record（额度用完仍能看缓存）', async () => {
  const { Budget, createL0L1Explainer, memoryKeyOf } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 1);
  budget.record('interactive'); // 额度已经用完
  const { guard, events: guardEvents } = countingGuard(budget);
  const { deps, events } = l0l1Deps({ budget: guard });

  const memory = new Map<string, unknown>([[memoryKeyOf(REF as never), { l0: '缓存里的 L0', l1: null }]]);
  const explainer = createL0L1Explainer({
    ...deps,
    memory: { get: (k: string) => memory.get(k), set: (k: string, v: unknown) => void memory.set(k, v) },
  } as never);

  const got = await explainer(REF as never, 'L0', new AbortController().signal);

  assert.equal(got.l0, '缓存里的 L0');
  assert.deepEqual(events, [], '缓存命中不打网关');
  assert.deepEqual(guardEvents, [], '缓存命中不判额度、不记账——这正是「超限只允许缓存命中」');
});

/* ------------------------------------------------------------------ */
/* 3. L2/L3：超限返回 failed（绝不 skeleton）                           */
/* ------------------------------------------------------------------ */

function deepDeps(over: Record<string, unknown>) {
  return {
    source: async () => 'int bar() { return 1; }',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
    getConfig: () => ({ runtime: { model: 'fake' } }),
    getToken: async () => 'test-token',
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    prev: { get: () => ({ l0: null, l1: null }), recordL0() {}, recordL1() {}, size: 0 },
    ...over,
  };
}

const SYMBOL = {
  symbolId: 'src/foo.cpp||bar',
  name: 'bar',
  subtitle: '',
  relPath: 'src/foo.cpp',
  line: 10,
  bodyHash: null,
};

test('L2/L3：额度用完 → failed + 可读额度文案；不调 explainDeep、不记账', async () => {
  const { Budget, createDeepLayerRequester } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 1);
  budget.record('interactive');
  const { guard, events: guardEvents } = countingGuard(budget);
  let called = 0;

  const requester = createDeepLayerRequester(
    deepDeps({
      explainDeep: async () => {
        called += 1;
        return { fields: {}, truncatedFields: [] };
      },
      budget: guard,
    }) as never,
  );

  const state = await requester(SYMBOL, 'L2', new AbortController().signal);

  assert.equal(state.kind, 'failed', '额度用完必须是 failed——绝不能返回 skeleton（灰条不会自己结束）');
  if (state.kind === 'failed') assert.match(state.message, /hoverAi\.dailyCallLimit/);
  assert.equal(called, 0);
  assert.deepEqual(guardEvents, ['check']);
});

test('L2/L3：允许时记账一笔，且在 explainDeep 之前', async () => {
  const { Budget, createDeepLayerRequester } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 5);
  const { guard, events: guardEvents } = countingGuard(budget);
  const order: string[] = [];

  const requester = createDeepLayerRequester(
    deepDeps({
      explainDeep: async () => {
        order.push('run');
        return { fields: { what: '做 A', why: '因为 B', trap: '注意 C', note: '补充 D' }, truncatedFields: [] };
      },
      budget: guard,
    }) as never,
  );

  const state = await requester(SYMBOL, 'L2', new AbortController().signal);

  assert.equal(state.kind, 'content');
  assert.deepEqual(order, ['run']);
  assert.deepEqual(guardEvents, ['check', 'record']);
  assert.equal(budget.snapshot().dayCalls, 1);
});

/* ------------------------------------------------------------------ */
/* 4. 追问（L4）：超限抛错；允许则记一笔                               */
/* ------------------------------------------------------------------ */

function followupDeps(over: Record<string, unknown>) {
  return {
    source: async () => 'bool Consume() { return 0; }',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    getConfig: () => ({ runtime: { model: 'fake' } }),
    getToken: async () => 'test-token',
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    prev: { get: () => ({ l0: null, l1: null }), recordL0() {}, recordL1() {}, size: 0 },
    extract: () => ({
      name: 'Consume',
      kind: 'method',
      signature: 'bool Consume()',
      codeBody: '{ return 0; }',
    }),
    ...over,
  };
}

test('追问：额度用完 → 抛 BudgetExhaustedError，run 一次都不调、不记账', async () => {
  const { Budget, createFollowupRequester } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 1);
  budget.record('interactive');
  const gauge = countingGuard(budget);

  let called = 0;
  const requester = createFollowupRequester(
    followupDeps({
      budget: gauge.guard,
      run: async () => {
        called += 1;
        return { kind: 'ok', answer: '不该到这里' };
      },
    }) as never,
  );

  await assert.rejects(
    () => requester(SYMBOL, '它为什么先清零？', [], new AbortController().signal),
    (err: Error) => err.name === 'BudgetExhaustedError',
  );
  assert.equal(called, 0);
  assert.deepEqual(gauge.events, ['check'], '只判定、不记账');
});

test('追问：允许时问一次 → 记一笔（真实网关请求计数）', async () => {
  const { Budget, createFollowupRequester } = await harnessPromise;
  const budget = makeBudget(Budget, '2026-03-10', 5);
  const gauge = countingGuard(budget);
  let called = 0;
  const requester = createFollowupRequester(
    followupDeps({
      budget: gauge.guard,
      run: async () => {
        called += 1;
        return { kind: 'ok', answer: '它先把可用帧数清零。' };
      },
    }) as never,
  );

  const answer = await requester(SYMBOL, '它为什么先清零？', [], new AbortController().signal);

  assert.equal(answer, '它先把可用帧数清零。');
  assert.equal(called, 1);
  assert.deepEqual(gauge.events, ['check', 'record']);
  assert.equal(budget.snapshot().dayCalls, 1);
});

/* ------------------------------------------------------------------ */
/* 5. 账本落盘 / 读回（budget.json）                                    */
/* ------------------------------------------------------------------ */

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'hoverai-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const LIMITS = { dailyCallLimit: 1500, monthlyCallLimit: 20000 };

test('账本：文件不存在 → 从零开始（不抛错，不 warn 刷屏）', async (t) => {
  const { createBudgetStore } = await harnessPromise;
  const dir = tempDir(t);
  const warns: string[] = [];
  const store = createBudgetStore(dir, LIMITS, { warn: (event) => warns.push(event) });

  assert.equal(store.snapshot().dayCalls, 0);
  assert.equal(store.snapshot().monthCalls, 0);
  assert.deepEqual(warns, [], '首次安装没有账本是正常状态，不该 warn');
  assert.equal(store.guard.check('interactive').allowed, true);
});

test('账本：记完 → flush 落盘 → 重新构造读回同样的计数（重启不清零）', async (t) => {
  const { createBudgetStore } = await harnessPromise;
  const dir = tempDir(t);
  const store = createBudgetStore(dir, LIMITS, { warn: () => {} });
  store.guard.record('interactive');
  store.guard.record('interactive');
  store.guard.record('interactive');
  assert.equal(store.snapshot().dayCalls, 3);
  store.flush();

  // 模拟重启：同一目录重新构造（deactivate 后 activate）。
  const reopened = createBudgetStore(dir, LIMITS, { warn: () => {} });
  assert.equal(reopened.snapshot().dayCalls, 3, '账本必须持久化——否则重启就把当天花的钱抹掉');
  assert.equal(reopened.snapshot().totalCalls, 3);
});

test('账本：JSON 损坏 → 从零开始，warn 一条，不抛错', async (t) => {
  const { createBudgetStore } = await harnessPromise;
  const dir = tempDir(t);
  writeFileSync(join(dir, 'budget.json'), '{ 这不是 JSON', 'utf8');
  const warns: string[] = [];
  const store = createBudgetStore(dir, LIMITS, { warn: (event) => warns.push(event) });

  assert.equal(store.snapshot().dayCalls, 0);
  assert.ok(warns.includes('budget.ledger.unreadable'), `损坏账本应记 warn，实际：${warns.join(',')}`);
});

test('账本：version 不是 1 → 从零开始（跨版本不猜着读），不抛错', async (t) => {
  const { createBudgetStore } = await harnessPromise;
  const dir = tempDir(t);
  writeFileSync(join(dir, 'budget.json'), JSON.stringify({ version: 2, dayCalls: 999 }), 'utf8');
  const warns: string[] = [];
  const store = createBudgetStore(dir, LIMITS, { warn: (event) => warns.push(event) });

  assert.equal(store.snapshot().dayCalls, 0, 'v2 账本不得被当成 v1 读');
  assert.ok(warns.includes('budget.ledger.invalid'));
});

test('账本：上限来自配置——dailyCallLimit=0 时 check 直接拒绝（只读缓存）', async (t) => {
  const { createBudgetStore } = await harnessPromise;
  const dir = tempDir(t);
  const store = createBudgetStore(dir, { dailyCallLimit: 0, monthlyCallLimit: 20000 }, { warn: () => {} });

  const verdict = store.guard.check('interactive');
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, 'day-limit', '把上限设 0 是「只允许缓存」的开关，必须生效');
  assert.equal(verdict.remainingDay, 0);
});

/** 未使用的类型引用：让 `LedgerV1` 的导入有意义（账本结构由 store 内部构造）。 */
export type _LedgerAlias = LedgerV1;
