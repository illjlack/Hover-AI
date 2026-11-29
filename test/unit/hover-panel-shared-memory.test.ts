/**
 * 「悬停与面板共享同一份 L0/L1 内容缓存」的行为单测。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要防的缺陷
 * ─────────────────────────────────────────────────────────────────────────
 * 实机测到：用户在悬停里已经拿到某符号的 L0/L1，再打开同一符号的面板，面板又把
 * L0/L1 各发一次真实网关请求（加上 L2/L3，一次打开共 4 次）。根因是两个 explainer
 * 各建一份 `MemoryLru`，面板根本读不到悬停写进去的那张表。
 *
 * 本测试用**同一个**假网关计数器代表「真实 explain 调用次数」，按真实路径跑两段：
 *   1. 悬停：`resolveContentHover`（core 编排，L0 + 后台 L1），把结果写进共享镜像；
 *   2. 面板：`createL0L1Explainer({ ..., memory })` 请求 L0/L1。
 * 断言面板阶段**不增加**网关调用次数——也就是悬停拿到的内容被面板命中，而不是重发。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么能纯 Node 测（不启动 VS Code）
 * ─────────────────────────────────────────────────────────────────────────
 * `resolveContentHover` 在 `src/core/hover-state.ts`，本身不碰 vscode。被测的
 * `createL0L1Explainer` 在 `src/vscode/adapters.ts`，顶部 `import * as vscode`，但被调
 * 函数体在运行时只调注入的 `source` / `syntax` / `glossary` / `explain`，从不触碰
 * vscode 成员。所以与 `deep-panel-wiring.test.ts` 一样用 `module.register` 把
 * `'vscode'` 解析成空模块即可。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 测试必须真能红（反向验证的靶子）
 * ─────────────────────────────────────────────────────────────────────────
 * 第 1 条若把「共享」改回「不共享」（`createL0L1Explainer` 不再查 `deps.memory`），
 * 面板会重发 L0/L1：`gatewayCalls` 从 2 变 4，`assert.equal(gatewayCalls, afterHover)`
 * 立即失败。第 2 条防止把 `memoryKeyOf` 写成常量键——那样不同符号会互相命中，
 * 本测试会看到「B 请求没打网关却拿到了 A 的内容」而失败。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

/* ------------------------------------------------------------------ */
/* 0. vscode 空桩（手法同 panel-wiring.test.ts / deep-panel-wiring.test.ts） */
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
const adaptersPromise = import('../../src/vscode/adapters.ts');
const hoverStatePromise = import('../../src/core/hover-state.ts');
const memoryPromise = import('../../src/core/cache/memory.ts');

/** 让出若干轮事件循环，等后台 L1 的 `.then` 微任务落定后再断言。 */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

/** 测试用的 `SymbolRef`（memoryKeyOf 只看 `relPath` + `word`）。 */
function makeRef(word: string, relPath = 'src/foo.cpp'): {
  relPath: string;
  languageId: string;
  line: number;
  character: number;
  word: string;
  documentVersion: number;
} {
  return { relPath, languageId: 'cpp', line: 10, character: 0, word, documentVersion: 1 };
}

/* ------------------------------------------------------------------ */
/* 1. 核心：悬停写入 → 面板命中，不再打网关                              */
/* ------------------------------------------------------------------ */

test('共享缓存：悬停先拿 L0/L1，面板再请求同一符号的 L0/L1 不增加网关调用', async () => {
  const { createL0L1Explainer } = await adaptersPromise;
  const { resolveContentHover, createInteractionGate, memoryKeyOf } = await hoverStatePromise;
  const { createMemoryLru } = await memoryPromise;

  // 一份**共享**镜像：悬停与面板用的是同一个实例（等价 `extension.ts` 的 state.sharedMemory）。
  const shared = createMemoryLru<{ l0: string | null; l1: { what: string; why: string } | null }>({ capacity: 50 });

  // 唯一的「真实网关」计数器：悬停侧与面板侧的假 explain 都累加它。
  let gatewayCalls = 0;

  const ref = makeRef('ConsumeFrozenSurfaceBuffers');

  // ── 悬停路径：core 编排，L0 同步返回、后台 L1 随后返回 ──
  const hoverExplain = async (
    _ref: unknown,
    layer: 'L0' | 'L1',
  ): Promise<{ l0: string | null; l1: { what: string; why: string } | null }> => {
    gatewayCalls += 1;
    if (layer === 'L0') return { l0: '它是把冻结表面消费掉的函数。', l1: null };
    return { l0: null, l1: { what: '它做什么', why: '它为什么这样写' } };
  };

  const hoverResult = await resolveContentHover(
    ref,
    {
      settings: { enabled: true, enabledLanguages: ['cpp'], hardTimeoutMs: 2500, hoverMaxLines: 10 },
      memory: shared,
      gate: createInteractionGate(),
      gateway: () => 'online',
      hasToken: () => true,
      explain: hoverExplain,
      logger: { debug: () => {}, info: () => {}, warn: () => {} },
      now: () => 1000,
    },
    new AbortController().signal,
  );
  assert.ok(hoverResult !== null, '悬停应产出内容');
  assert.equal(hoverResult.vm.l0, '它是把冻结表面消费掉的函数。');

  // 等后台 L1 落定并合并进镜像。
  await tick();
  assert.equal(gatewayCalls, 2, '悬停阶段应为 L0 + 后台 L1 共 2 次网关调用');
  const merged = shared.get(memoryKeyOf(ref));
  assert.equal(merged?.l0, '它是把冻结表面消费掉的函数。', '悬停应把 L0 写进共享镜像');
  assert.deepEqual(merged?.l1, { what: '它做什么', why: '它为什么这样写' }, '后台 L1 应合并进共享镜像');
  const afterHover = gatewayCalls;

  // ── 面板路径：同一个 `memory`，请求 L0 / L1 ──
  const panelExplainImpl = async (): Promise<unknown> => {
    gatewayCalls += 1; // 命中共享缓存时**不应**走到这里
    return { layer: { fields: {}, terms: [] } };
  };
  const panelExplain = createL0L1Explainer({
    source: async () => 'void ConsumeFrozenSurfaceBuffers() {}',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
    getConfig: () => ({ runtime: { model: 'fake' } }) as never,
    getToken: async () => 'test-token',
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    memory: shared,
    explain: panelExplainImpl as never,
  });

  const panelL0 = await panelExplain(ref, 'L0', new AbortController().signal);
  const panelL1 = await panelExplain(ref, 'L1', new AbortController().signal);

  // 关键断言：面板命中共享镜像，网关调用次数**原地不动**（N 而不是 2N）。
  assert.equal(
    gatewayCalls,
    afterHover,
    `面板请求 L0/L1 不得再打网关：悬停阶段 ${afterHover} 次，面板后又变 ${gatewayCalls} 次`,
  );
  assert.equal(afterHover, 2, '悬停阶段总共 2 次（L0 + 后台 L1），面板不得再加');
  // 内容确实来自共享镜像（而不是空内容）。
  assert.equal(panelL0.l0, '它是把冻结表面消费掉的函数。', '面板 L0 应拿到悬停写入的正文');
  assert.deepEqual(panelL1.l1, { what: '它做什么', why: '它为什么这样写' }, '面板 L1 应拿到悬停写入的正文');
  // 只返回被请求的那一层，另一层置 null（防串层）。
  assert.equal(panelL0.l1, null, 'L0 请求不得顺带返回 L1');
  assert.equal(panelL1.l0, null, 'L1 请求不得顺带返回 L0');
});

/* ------------------------------------------------------------------ */
/* 2. 不同符号不得互相命中（防止 key 写成常量）                          */
/* ------------------------------------------------------------------ */

test('共享缓存：不同符号不互相命中——B 未缓存时必须照常打网关、拿到 B 自己的内容', async () => {
  const { createL0L1Explainer } = await adaptersPromise;
  const { mergeLayerIntoMemory, memoryKeyOf } = await hoverStatePromise;
  const { createMemoryLru } = await memoryPromise;

  const shared = createMemoryLru<{ l0: string | null; l1: { what: string; why: string } | null }>({ capacity: 50 });

  const refA = makeRef('FuncA', 'src/a.cpp');
  const refB = makeRef('FuncB', 'src/b.cpp');
  // 只给 A 写缓存。
  mergeLayerIntoMemory(shared, memoryKeyOf(refA), 'L0', { l0: 'A 的正文', l1: null });
  assert.equal(shared.get(memoryKeyOf(refB)), undefined, '前置：B 不该有任何缓存');

  let gatewayCalls = 0;
  const panelExplain = createL0L1Explainer({
    source: async () => 'void FuncB() {}',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
    getConfig: () => ({ runtime: { model: 'fake' } }) as never,
    getToken: async () => 'test-token',
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    memory: shared,
    // 假 explain 返回 B 自己的内容（`toHoverCached` 从 `fields.text` 取 L0）。
    explain: (async () => {
      gatewayCalls += 1;
      // 必须带 `ctx`：`toHoverCached` 要从 `result.ctx.kind` 取符号种类标签
      // （`HoverCached.kindLabel`，详见 `docs/notes/commander-open-issues.md` §67.7）。
      // 假 explain 省掉 ctx 会让它抛 TypeError——这不是测试太严，而是把
      // 「生产里 `ExplainResult` 恒带 ctx」这个事实写进了夹具契约。
      return { layer: { fields: { text: 'B 的正文' }, terms: [] }, ctx: { kind: 'function' } };
    }) as never,
  });

  const got = await panelExplain(refB, 'L0', new AbortController().signal);

  // 没命中 A 的缓存：必须照常打网关 —— 若 key 被写成常量，这里会保持 0 并返回 'A 的正文'。
  assert.equal(gatewayCalls, 1, 'B 未缓存，必须发一次网关请求（说明没有误命中 A）');
  assert.equal(got.l0, 'B 的正文', 'B 必须返回自己的内容，而不是 A 的');
  // 成功结果也应合并回 B 自己的键。
  assert.equal(shared.get(memoryKeyOf(refB))?.l0, 'B 的正文', 'B 的请求结果应写回 B 的键');
  // 且没有污染 A。
  assert.equal(shared.get(memoryKeyOf(refA))?.l0, 'A 的正文', 'A 的缓存不得被 B 的请求改写');
});

/* ------------------------------------------------------------------ */
/* kindLabel：符号种类标签必须真的被填上（§67.7）                        */
/* ------------------------------------------------------------------ */

/**
 * 这一组守的是「设计承诺 vs 生产行为」的缺口：
 *
 * `HoverCached.kindLabel` 的注释写着「符号种类的中文标签（`03` §2.5 的
 * `函数 · 文件:行`）」，但 2026-11-29 审计发现全仓**从未给它赋过值**——
 * 于是设计文档里反复出现的「函数 · rs_main_thread.cpp:268」，生产里一直是
 * 「符号 · rs_main_thread.cpp:268」，面板预置问题也拿不到 `kind`，
 * 6 条生成规则里 4 条永远打不中（§67）。
 *
 * 用真值表而不是「能跑通」：`kind` → 期望标签是**逐项写死**的。
 * 若有人把 `KIND_NOUNS` 的某一项改掉、或把 `unknown` 也映射成中文，
 * 下面的断言会立刻指出是哪一个。
 */

test('kindLabel：每种 SymbolKind 都映射成 KIND_NOUNS 里的中文，unknown 保持 null', async () => {
  const { KIND_NOUNS } = await import('../../src/core/prompt/presets.ts');
  const { createL0L1Explainer } = await adaptersPromise;
  const kinds = ['function', 'method', 'class', 'struct', 'union', 'enum', 'enumerator', 'macro', 'constant', 'typedef', 'field', 'namespace', 'unknown'] as const;

  for (const kind of kinds) {
    const explainer = createL0L1Explainer({
      source: async () => 'void f() {}',
      syntax: async () => ({ parse: () => null, dispose: () => {} }),
      glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
      getConfig: () => ({ runtime: { model: 'fake' } }) as never,
      getToken: async () => 'test-token',
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      explain: (async () => ({
        layer: { fields: { text: '正文' }, terms: [] },
        ctx: { kind },
      })) as never,
    });
    const got = await explainer(
      { relPath: 'a.cpp', languageId: 'cpp', line: 1, character: 0, word: `f_${kind}`, documentVersion: 1 },
      'L0',
      new AbortController().signal,
    );
    const expected = KIND_NOUNS[kind] ?? null;
    assert.equal(got.kindLabel, expected, `kind=${kind} 的标签应为 ${String(expected)}`);
    if (kind === 'unknown') {
      assert.equal(got.kindLabel, null, 'unknown 不该编一个中文标签——副标题退回「符号」是对的');
    }
  }
});

test('kindLabel：L1 成功时同样带标签（L0/L1 两条分支都不能漏）', async () => {
  const { createL0L1Explainer } = await adaptersPromise;
  const explainer = createL0L1Explainer({
    source: async () => 'void f() {}',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
    getConfig: () => ({ runtime: { model: 'fake' } }) as never,
    getToken: async () => 'test-token',
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    explain: (async () => ({
      layer: { fields: { what: '做什么', why: '为什么' }, terms: [] },
      ctx: { kind: 'macro' },
    })) as never,
  });
  const got = await explainer(
    { relPath: 'a.h', languageId: 'cpp', line: 5, character: 0, word: 'RS_LOGD', documentVersion: 1 },
    'L1',
    new AbortController().signal,
  );
  assert.equal(got.kindLabel, '宏');
  assert.deepEqual(got.l1, { what: '做什么', why: '为什么' });
});
