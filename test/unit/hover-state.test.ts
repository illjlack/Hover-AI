/**
 * `src/core/hover-state.ts` 单测。
 *
 * 覆盖范围：
 * 1. `decide()` 的 12 条判定（派单列 11 条，「无语言白名单」是第 2 条的一部分），
 *    逐条一个用例，测试名标注它对应 `03` §2.5 的哪一步。
 * 2. `shouldAbortOnCancel` / `timeoutMessage`（S4 / S2）。
 * 3. 交互闸（1.5s 去重 + 全局并发 2）与 anchorKey 小 LRU（`03` §5.4 / §3.3）。
 * 4. 内容编排 `resolveContentHover`：缓存、超时、取消、离线、扫描模式、额度护栏。
 *
 * 所有 `explain` 都是假函数，**不打任何真实网关**。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_INFLIGHT_REQUESTS,
  anchorKeyOf,
  budgetViewModel,
  contentViewModel,
  createAnchorLru,
  createInteractionGate,
  decide,
  layerFromMemory,
  memoryKeyOf,
  mergeLayerIntoMemory,
  offlineViewModel,
  resolveContentHover,
  shouldAbortOnCancel,
  shouldStartL1,
  timeoutMessage,
  timeoutViewModel,
  type DecideInput,
  type HoverCached,
  type HoverProviderDeps,
  type MemoryLike,
} from '../../src/core/hover-state.ts';
import type { SymbolRef } from '../../src/core/types.ts';

/** 一份「一切正常」的输入；每条用例只覆盖自己关心的字段。 */
function input(overrides: Partial<DecideInput> = {}): DecideInput {
  return {
    enabled: true,
    enabledLanguages: ['cpp', 'c'],
    languageId: 'cpp',
    word: 'ConsumeFrozenSurfaceBuffers',
    cancelled: false,
    recentlyRequested: false,
    inflightCount: 0,
    memoryHit: null,
    gateway: 'online',
    hasToken: true,
    budget: null,
    ...overrides,
  };
}

const ref: SymbolRef = {
  relPath: 'render_service/core/rs_main_thread.cpp',
  languageId: 'cpp',
  line: 268,
  character: 7,
  word: 'ConsumeFrozenSurfaceBuffers',
  documentVersion: 3,
};

const cached: HoverCached = { l0: '消费冻结表面的缓冲区。', l1: { what: '它的作用', why: '它在这里的原因' } };

/* ------------------------------------------------------------------ */
/* 一、decide() 逐条                                                     */
/* ------------------------------------------------------------------ */

test('规则 1（S0）：hoverAi.enabled=false → no-symbol，不请求', () => {
  const d = decide(input({ enabled: false }));
  assert.equal(d.stage, 'no-symbol');
  assert.equal(d.shouldRequest, false);
  assert.match(d.reason, /^s0\.disabled:/);
});

test('规则 2（S0）：languageId 不在 enabledLanguages → no-symbol，不请求', () => {
  const d = decide(input({ languageId: 'python' }));
  assert.equal(d.stage, 'no-symbol');
  assert.equal(d.shouldRequest, false);
  assert.match(d.reason, /^s0\.language:/);
});

test('规则 3（S0）：word=null → no-symbol，不请求', () => {
  const d = decide(input({ word: null }));
  assert.equal(d.stage, 'no-symbol');
  assert.equal(d.reason, 's0.no-word: 光标处没有可识别的单词，不响应');
  assert.equal(d.shouldRequest, false);
});

test('规则 4（S0）：cancelled=true → no-symbol，不请求', () => {
  const d = decide(input({ cancelled: true }));
  assert.equal(d.stage, 'no-symbol');
  assert.equal(d.shouldRequest, false);
  assert.match(d.reason, /^s0\.cancelled:/);
});

test('规则 5（S0 / §6.4 首行）：无令牌 → offline，不请求', () => {
  const d = decide(input({ hasToken: false }));
  assert.equal(d.stage, 'offline');
  assert.equal(d.shouldRequest, false);
  assert.match(d.reason, /^s0\.no-token:/);
});

test('规则 6（S0 / §6.2）：gateway=authError → offline，不请求', () => {
  const d = decide(input({ gateway: 'authError' }));
  assert.equal(d.stage, 'offline');
  assert.equal(d.shouldRequest, false);
  assert.match(d.reason, /^s0\.auth-error:/);
});

test('规则 7（S1 ②）：内存镜像命中 → cache，不请求，cached 填上', () => {
  const d = decide(input({ memoryHit: cached }));
  assert.equal(d.stage, 'cache');
  assert.equal(d.shouldRequest, false);
  assert.deepEqual(d.cached, cached);
  assert.match(d.reason, /^s1\.cache:/);
});

test('规则 8（S0 / §2.5）：inflightCount>=2 → 不发请求也不排队，无缓存时 skeleton', () => {
  const d = decide(input({ inflightCount: MAX_INFLIGHT_REQUESTS }));
  assert.equal(d.stage, 'skeleton');
  assert.equal(d.shouldRequest, false);
  assert.equal(d.cached, null);
  assert.match(d.reason, /^s0\.inflight-limit:/);
});

test('规则 9（S0 / U2）：recentlyRequested → network，复用已在途 promise，不新发', () => {
  const d = decide(input({ recentlyRequested: true }));
  assert.equal(d.stage, 'network');
  assert.equal(d.shouldRequest, false);
  assert.match(d.reason, /^s0\.dedupe:/);
});

test('规则 10（S0 / §6.2）：gateway=offline → offline，shouldRequest=false（离线只走缓存）', () => {
  const d = decide(input({ gateway: 'offline' }));
  assert.equal(d.stage, 'offline');
  assert.equal(d.shouldRequest, false);
  assert.match(d.reason, /^s0\.offline:/);
});

test('规则 11（S2）：其余情形 → skeleton + shouldRequest=true', () => {
  const d = decide(input());
  assert.equal(d.stage, 'skeleton');
  assert.equal(d.shouldRequest, true);
  assert.match(d.reason, /^s2\.request:/);
});

test('规则 11 的 degraded：与 online 走同一条路（§6.2：差别只在重试策略）', () => {
  const d = decide(input({ gateway: 'degraded' }));
  assert.equal(d.stage, 'skeleton');
  assert.equal(d.shouldRequest, true);
});

/* ------------------------------------------------------------------ */
/* 二、优先级与边界                                                      */
/* ------------------------------------------------------------------ */

test('边界：inflightCount=1 时仍发请求（上限是 2，不是 1）', () => {
  const d = decide(input({ inflightCount: 1 }));
  assert.equal(d.shouldRequest, true);
  assert.equal(d.stage, 'skeleton');
});

test('边界：inflightCount=2 时不发请求', () => {
  const d = decide(input({ inflightCount: 2 }));
  assert.equal(d.shouldRequest, false);
});

test('优先级：memoryHit 且 gateway=offline → cache 且 shouldRequest=false（缓存优先于离线判断）', () => {
  const d = decide(input({ memoryHit: cached, gateway: 'offline' }));
  assert.equal(d.stage, 'cache');
  assert.equal(d.shouldRequest, false);
});

test('优先级：!hasToken 且 memoryHit 非空 → 仍判 offline（§6.4 首行），但把缓存带出去', () => {
  // 判定顺序第 5 条在缓存之前：03 §6.4 第一行「无令牌 → 显示未配置令牌」优先。
  // 但 `cached` 字段非空，供调用方在引导卡之外仍展示本地既得内容（报告里的待裁定项）。
  const d = decide(input({ hasToken: false, memoryHit: cached }));
  assert.equal(d.stage, 'offline');
  assert.equal(d.shouldRequest, false);
  assert.deepEqual(d.cached, cached);
});

test('优先级：cancelled 早于 hasToken（取消优先于离线）', () => {
  const d = decide(input({ cancelled: true, hasToken: false }));
  assert.equal(d.stage, 'no-symbol');
});

test('优先级：authError 早于 memoryHit（§6.4：鉴权失败优先于缓存展示）', () => {
  const d = decide(input({ gateway: 'authError', memoryHit: cached }));
  assert.equal(d.stage, 'offline');
  assert.deepEqual(d.cached, cached);
});

/* ------------------------------------------------------------------ */
/* 三、S4 取消与 S2 超时文案                                             */
/* ------------------------------------------------------------------ */

test('S4：shouldAbortOnCancel(L0)=true、(L1)=false（L1 是第二次悬停要用的）', () => {
  assert.equal(shouldAbortOnCancel('L0'), true);
  assert.equal(shouldAbortOnCancel('L1'), false);
});

test('S2：timeoutMessage 自包含：含符号名与 relPath:line', () => {
  const msg = timeoutMessage('ConsumeFrozenSurfaceBuffers', 'render_service/core/rs_main_thread.cpp', 268);
  assert.match(msg, /ConsumeFrozenSurfaceBuffers/);
  assert.match(msg, /rs_main_thread\.cpp:268/);
});

test('S2：timeoutMessage 只含「正在生成」类合规措辞，不含「正在解释」「加载中」', () => {
  const msg = timeoutMessage('Foo', 'a/b.cpp', 1);
  assert.match(msg, /正在生成/);
  assert.doesNotMatch(msg, /正在解释/);
  assert.doesNotMatch(msg, /加载中/);
  assert.doesNotMatch(msg, /Loading/i);
});

test('S2：悬停超时后还能重试或继续查 C++ 调用关系', () => {
  const vm = timeoutViewModel(ref);
  assert.equal(vm.kind, 'offline');
  assert.deepEqual(vm.links.map((l) => l.command), ['hoverAi.retryThis', 'hoverAi.showRelations']);
  assert.match(vm.l0 ?? '', /rs_main_thread\.cpp:268/);
});

test('内容块模型：标题/副标题/链接来自常量，kind=content', () => {
  const vm = contentViewModel(ref, cached, '函数');
  assert.equal(vm.kind, 'content');
  assert.equal(vm.subtitle, '函数 · render_service/core/rs_main_thread.cpp:268');
  assert.deepEqual(
    vm.links.map((l) => l.command),
    ['hoverAi.openPanel', 'hoverAi.openEditorPanel', 'hoverAi.explainDeeper', 'hoverAi.showRelations', 'hoverAi.askAbout'],
  );
});

test('内容块模型：镜像里的 confidence="low" 透传进 vm；缺省时不写该字段', () => {
  // 这条守的是「low 能到读者眼前」的唯一通路：符号块在抽取前返回、拿不到 confidence，
  // 内容块是抽取之后才有，所以必须由 `contentViewModel` 把镜像里的 confidence 带进 vm，
  // 否则 `renderContentBlock` 无从判断是否需要提示。
  const low = contentViewModel(ref, { ...cached, confidence: 'low' }, '函数');
  assert.equal(low.confidence, 'low');

  // 缺省（镜像里没有该字段）时 vm 上也不得有这个键——保持「有无字段」与「是否提示」一一对应。
  const plain = contentViewModel(ref, cached, '函数');
  assert.ok(!('confidence' in plain), 'confidence 缺省时不得写出该字段');
});

test('离线块模型：展示缓存内容时带上缓存里的 confidence（换卡片形态不丢警告）', () => {
  // 网关离线 / 未配令牌时展示的仍是缓存内容，`low` 必须照样进 vm，否则
  // `renderOfflineBlock` 无从判断要不要提示「符号位置可能识别有误」。
  const vm = offlineViewModel(ref, 'offline', { ...cached, confidence: 'low' });
  assert.equal(vm.kind, 'offline');
  assert.equal(vm.confidence, 'low');

  // 没有缓存时不带（此时展示的是状态说明，不是某次抽取的内容）。
  const bare = offlineViewModel(ref, 'no-token', null);
  assert.ok(!('confidence' in bare), '无缓存时不得凭空写 confidence');

  // 缓存里没有该字段时也不写（与 contentViewModel 同一口径）。
  const plain = offlineViewModel(ref, 'offline', cached);
  assert.ok(!('confidence' in plain));
});

test('额度块模型：展示缓存内容时带上缓存里的 confidence', () => {
  const verdict = { reason: 'day-limit' as const, remainingDay: 0, remainingMonth: 10, resetInMs: 3_600_000 };
  const vm = budgetViewModel(ref, verdict, { ...cached, confidence: 'low' });
  assert.equal(vm.kind, 'offline');
  assert.equal(vm.confidence, 'low');
  assert.ok(!('confidence' in budgetViewModel(ref, verdict, null)));
});

test('离线 / 额度块模型：缓存里的真定义随缓存带出（与网关状态无关）', () => {
  const definition = { path: 'src/a.cpp', line: 9, uri: 'file:///w/src/a.cpp' };
  const verdict = { reason: 'day-limit' as const, remainingDay: 0, remainingMonth: 10, resetInMs: 3_600_000 };
  const cachedWithDefinition = { ...cached, definition };
  assert.deepEqual(offlineViewModel(ref, 'offline', cachedWithDefinition).definition, definition);
  assert.deepEqual(budgetViewModel(ref, verdict, cachedWithDefinition).definition, definition);
  // 没有缓存 / 缓存里没有该字段时都不写这个键。
  assert.ok(!('definition' in offlineViewModel(ref, 'no-token', null)));
  assert.ok(!('definition' in offlineViewModel(ref, 'offline', cached)));
  assert.ok(!('definition' in budgetViewModel(ref, verdict, cached)));
});

/** 极简内存镜像（只实现 `layerFromMemory` / `mergeLayerIntoMemory` 用到的两个方法）。 */
function memoryOf(): MemoryLike {
  const map = new Map<string, HoverCached>();
  return {
    get: (key) => map.get(key),
    set: (key, value) => {
      map.set(key, value);
    },
  };
}

test('layerFromMemory：命中 L0 时把 confidence 一起带出（面板/二次悬停不丢 low）', () => {
  const mem = memoryOf();
  const key = memoryKeyOf(ref);
  mem.set(key, { l0: '正文', l1: null, confidence: 'low' });

  const hit = layerFromMemory(mem, key, 'L0');
  assert.equal(hit?.l0, '正文');
  assert.equal(hit?.confidence, 'low', 'confidence 是符号级事实，需随按层取回一起带出');
});

test('mergeLayerIntoMemory：后到的 L1 未带 confidence 时保留先到 L0 写入的 low', () => {
  const mem = memoryOf();
  const key = memoryKeyOf(ref);
  // 模拟悬停：L0 首发就带 low（L1 后台请求可能没带，不能把已写入的 low 冲成 undefined）。
  mem.set(key, { l0: '正文', l1: null, confidence: 'low' });
  mergeLayerIntoMemory(mem, key, 'L1', { l0: null, l1: { what: 'w', why: 'y' } });

  assert.equal(mem.get(key)?.confidence, 'low', 'L1 合并不得丢掉 L0 已写入的 confidence');
  assert.equal(layerFromMemory(mem, key, 'L0')?.confidence, 'low');
  assert.equal(layerFromMemory(mem, key, 'L1')?.confidence, 'low');
});

/* ------------------------------------------------------------------ */
/* 四、交互闸（03 §5.4）                                                 */
/* ------------------------------------------------------------------ */

test('交互闸：同符号 1.5s 内第二次 → recentlyRequested=true，复用同一 promise', async () => {
  const gate = createInteractionGate();
  const p = gate.run('k', 1000, async () => cached);
  assert.ok(p !== null);
  const p2 = gate.recent('k', 1500);
  assert.equal(p2, p, '1.5s 窗口内应拿到同一个 promise 实例');
  assert.equal(gate.snapshot('k', 1500).recentlyRequested, true);
  await p;
});

test('交互闸：同符号正好 1.5s → 已过期，重算', async () => {
  const gate = createInteractionGate();
  await gate.run('k', 1000, async () => cached);
  assert.equal(gate.recent('k', 1000 + 1500), undefined);
  assert.equal(gate.snapshot('k', 1000 + 1500).recentlyRequested, false);
});

test('交互闸：全局在途上限 2，第 3 个 run 返回 null（不排队）', async () => {
  const gate = createInteractionGate();
  let release: (() => void) | undefined;
  const blocker = new Promise<void>((r) => {
    release = r;
  });
  const p1 = gate.run('a', 0, async () => {
    await blocker;
    return cached;
  });
  const p2 = gate.run('b', 0, async () => {
    await blocker;
    return cached;
  });
  assert.ok(p1 !== null && p2 !== null);
  assert.equal(gate.inflightCount, 2);
  assert.equal(gate.run('c', 0, async () => cached), null, '第 3 个必须直接放弃');
  release?.();
  await Promise.all([p1, p2]);
  assert.equal(gate.inflightCount, 0, '结束后在途计数归零');
});

test('交互闸：clear 清空计数与窗口', async () => {
  const gate = createInteractionGate();
  await gate.run('k', 0, async () => cached);
  gate.clear();
  assert.equal(gate.inflightCount, 0);
  assert.equal(gate.last, null);
  assert.equal(gate.snapshot('k', 0).recentlyRequested, false);
});

test('扫描模式：不同符号间隔 < 1.5s 不启动 L1；同符号总是启动', () => {
  const prev = { at: 1000, key: 'a' };
  assert.equal(shouldStartL1(prev, 'b', 1200), false);
  assert.equal(shouldStartL1(prev, 'b', 2500), true);
  assert.equal(shouldStartL1(prev, 'a', 1100), true);
  assert.equal(shouldStartL1(null, 'x', 0), true);
});

/* ------------------------------------------------------------------ */
/* 五、anchorKey 小 LRU（03 §3.3）                                       */
/* ------------------------------------------------------------------ */

test('anchorKey：口径逐字照 03 §3.3', () => {
  assert.equal(anchorKeyOf('file:///a/b.cpp', 268, 7, 33, 9), 'file:///a/b.cpp|268|7-33|9');
});

test('anchorKey LRU：命中、容量淘汰最旧、clear', () => {
  const lru = createAnchorLru(2);
  const a = { ...ref, word: 'a' };
  const b = { ...ref, word: 'b' };
  const c = { ...ref, word: 'c' };
  lru.set('1', a);
  lru.set('2', b);
  assert.equal(lru.get('1')?.word, 'a');
  lru.set('3', c); // 淘汰最旧的 '1'
  assert.equal(lru.get('1'), undefined);
  assert.equal(lru.get('2')?.word, 'b');
  assert.equal(lru.get('3')?.word, 'c');
  assert.equal(lru.size, 2);
  lru.clear();
  assert.equal(lru.size, 0);
});

test('anchorKey LRU：重写同一 key 不被当成最旧淘汰', () => {
  const lru = createAnchorLru(2);
  lru.set('1', ref);
  lru.set('2', ref);
  lru.set('1', { ...ref, word: 'again' }); // 1 变成最新
  lru.set('3', ref); // 淘汰 2
  assert.equal(lru.get('1')?.word, 'again');
  assert.equal(lru.get('2'), undefined);
});

test('memoryKeyOf：区分同名位置、源码版本、文件 URI 和解释配置', () => {
  const original = memoryKeyOf(ref);
  assert.notEqual(memoryKeyOf({ ...ref, line: ref.line + 1 }), original);
  assert.notEqual(memoryKeyOf({ ...ref, character: ref.character + 1 }), original);
  assert.notEqual(memoryKeyOf({ ...ref, documentVersion: ref.documentVersion + 1 }), original);
  assert.notEqual(memoryKeyOf({ ...ref, documentUri: 'file:///other/main.cpp' }), original);
  assert.notEqual(memoryKeyOf({ ...ref, cacheScope: 'openharmony' }), original);
});

/* ------------------------------------------------------------------ */
/* 六、内容编排 resolveContentHover（03 §2.5 S1/S2/S3）                  */
/* ------------------------------------------------------------------ */

/** 一个最小可用的假依赖；`explain` 永远不打真实网关。 */
function makeDeps(overrides: Partial<HoverProviderDeps> = {}): HoverProviderDeps {
  const memory = new Map<string, HoverCached>();
  return {
    settings: { enabled: true, enabledLanguages: ['cpp'], hardTimeoutMs: 2500, hoverMaxLines: 10 },
    memory: {
      get: (k) => memory.get(k),
      set: (k, v) => {
        memory.set(k, v);
      },
    },
    gate: createInteractionGate(),
    gateway: () => 'online',
    hasToken: () => true,
    explain: async () => ({ l0: '一句话', l1: null }),
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined },
    now: () => 1000,
    ...overrides,
  };
}

test('编排：缓存命中 → 直接给内容块，不调 explain', async () => {
  const mem = new Map<string, HoverCached>([[memoryKeyOf(ref), cached]]);
  let called = 0;
  const deps = makeDeps({
    memory: {
      get: (k) => mem.get(k),
      set: (k, v) => {
        mem.set(k, v);
      },
    },
    explain: async () => {
      called += 1;
      return { l0: '', l1: null };
    },
  });
  const out = await resolveContentHover(ref, deps, new AbortController().signal);
  assert.ok(out !== null);
  assert.equal(out.decision.stage, 'cache');
  assert.equal(out.vm.kind, 'content');
  assert.equal(out.vm.l0, cached.l0);
  assert.equal(called, 0, '命中缓存绝不能发起请求');
});

test('编排：正常返回 → 内容块 + 写入内存镜像，并登记后台 L1', async () => {
  const mem = new Map<string, HoverCached>();
  const layers: string[] = [];
  let l1Resolve: ((v: HoverCached) => void) | undefined;
  const deps = makeDeps({
    memory: {
      get: (k) => mem.get(k),
      set: (k, v) => {
        mem.set(k, v);
      },
    },
    now: () => 1000,
    explain: (_, layer) => {
      layers.push(layer);
      if (layer === 'L0') return Promise.resolve({ l0: 'L0 正文', l1: null });
      return new Promise<HoverCached>((r) => {
        l1Resolve = r;
      });
    },
  });
  const out = await resolveContentHover(ref, deps, new AbortController().signal);
  assert.ok(out !== null);
  assert.equal(out.decision.stage, 'skeleton');
  assert.equal(out.vm.l0, 'L0 正文');
  assert.deepEqual(mem.get(memoryKeyOf(ref)), { l0: 'L0 正文', l1: null });
  assert.deepEqual(layers, ['L0', 'L1']);
  // L1 完成后合并进镜像，但**不触发重渲染**（S3）。
  l1Resolve?.({ l0: null, l1: { what: '它在做什么', why: '它在这里的原因' } });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(mem.get(memoryKeyOf(ref))?.l1, { what: '它在做什么', why: '它在这里的原因' });
});

test('编排：超时 → 自包含短块（kind=offline），带符号名与位置', async () => {
  const deps = makeDeps({
    settings: { enabled: true, enabledLanguages: ['cpp'], hardTimeoutMs: 1, hoverMaxLines: 10 },
    explain: () => new Promise(() => undefined), // 永不返回
    sleep: () => Promise.resolve(), // 立即「超时」
  });
  const out = await resolveContentHover(ref, deps, new AbortController().signal);
  assert.ok(out !== null);
  assert.equal(out.decision.stage, 'timeout');
  assert.equal(out.vm.kind, 'offline');
  assert.match(out.vm.l0 ?? '', /ConsumeFrozenSurfaceBuffers/);
  assert.match(out.vm.l0 ?? '', /rs_main_thread\.cpp:268/);
  assert.deepEqual(out.vm.links.map((l) => l.command), ['hoverAi.retryThis', 'hoverAi.showRelations']);
});

test('编排：网关异常 → 降级为离线提示块，不抛栈', async () => {
  const deps = makeDeps({
    explain: () => Promise.reject(new Error('ECONNREFUSED')),
  });
  const out = await resolveContentHover(ref, deps, new AbortController().signal);
  assert.ok(out !== null);
  assert.equal(out.vm.kind, 'offline');
  assert.match(out.vm.l0 ?? '', /未能生成讲解/);
});

test('编排：取消（signal 已 abort）→ null，不发起请求', async () => {
  let called = 0;
  const deps = makeDeps({
    explain: async () => {
      called += 1;
      return { l0: '', l1: null };
    },
  });
  const ac = new AbortController();
  ac.abort();
  const out = await resolveContentHover(ref, deps, ac.signal);
  assert.equal(out, null);
  assert.equal(called, 0);
});

test('编排：额度用完 → 额度卡片（可读提示 + 打开面板链接），explain 一次都不调', async () => {
  // 这条接在「悬停编排」一节里，是因为它守的是**生产接线**：`decide()` 的 budget
  // 分支若被删/被挪到缓存判定之前，这里要么拿到 skeleton（打了网关）要么拿到 null
  // （什么也没有）——两种情况都会让下面的断言失败。用真 `Budget` 而不是假护栏，
  // 判定口径与生产同一份代码。更细的接线用例见 `budget-wiring.test.ts`。
  const { Budget } = await import('../../src/core/budget.ts');
  const { budgetGuardOf } = await import('../../src/core/budget-port.ts');
  const budget = new Budget(
    { version: 1, day: '', month: '', dayCalls: 0, monthCalls: 0, totalCalls: 0, gatewayDaily: [] },
    { dailyCallLimit: 1, monthlyCallLimit: 1000 },
  );
  budget.record('interactive'); // 用掉当天唯一一次

  let called = 0;
  const deps = makeDeps({
    budget: budgetGuardOf(budget),
    explain: async () => {
      called += 1;
      return { l0: '', l1: null };
    },
  });
  const out = await resolveContentHover(ref, deps, new AbortController().signal);

  assert.ok(out !== null);
  assert.equal(out.decision.stage, 'budget');
  assert.equal(out.vm.kind, 'offline');
  assert.match(out.vm.l0 ?? '', /额度/);
  assert.ok(out.vm.links.some((l) => l.command === 'hoverAi.openPanel'));
  assert.equal(called, 0, '额度用完绝不能打网关');
});

test('编排：无令牌 → 未配置 AI 连接块和配置链接，不发起请求', async () => {
  let called = 0;
  const deps = makeDeps({
    hasToken: () => false,
    explain: async () => {
      called += 1;
      return { l0: '', l1: null };
    },
  });
  const out = await resolveContentHover(ref, deps, new AbortController().signal);
  assert.ok(out !== null);
  assert.equal(out.vm.kind, 'offline');
  assert.match(out.vm.l0 ?? '', /尚未配置 AI 连接/);
  assert.deepEqual(out.vm.links.map((l) => l.command), ['hoverAi.configureConnection', 'hoverAi.showRelations']);
  assert.equal(called, 0);
});

test('编排：离线且无缓存 → 离线模式块，不发起请求', async () => {
  let called = 0;
  const deps = makeDeps({
    gateway: () => 'offline',
    explain: async () => {
      called += 1;
      return { l0: '', l1: null };
    },
  });
  const out = await resolveContentHover(ref, deps, new AbortController().signal);
  assert.ok(out !== null);
  assert.match(out.vm.l0 ?? '', /未能生成讲解/);
  assert.doesNotMatch(out.vm.l0 ?? '', /缓存|上次/);
  assert.equal(called, 0);
});

test('编排：离线但命中缓存 → 展示缓存内容，状态说明退成脚注', async () => {
  const mem = new Map<string, HoverCached>([[memoryKeyOf(ref), cached]]);
  const deps = makeDeps({
    gateway: () => 'offline',
    memory: {
      get: (k) => mem.get(k),
      set: (k, v) => {
        mem.set(k, v);
      },
    },
  });
  const out = await resolveContentHover(ref, deps, new AbortController().signal);
  assert.ok(out !== null);
  assert.equal(out.decision.stage, 'cache', '缓存优先于离线判断');
  assert.equal(out.vm.l0, cached.l0);
});

test('编排：全局在途已满 → 返回 null（不排队）', async () => {
  const gate = createInteractionGate();
  let release: (() => void) | undefined;
  const blocker = new Promise<void>((r) => {
    release = r;
  });
  void gate.run('a', 0, async () => {
    await blocker;
    return cached;
  });
  void gate.run('b', 0, async () => {
    await blocker;
    return cached;
  });
  let called = 0;
  const deps = makeDeps({
    gate,
    explain: async () => {
      called += 1;
      return { l0: '', l1: null };
    },
  });
  const out = await resolveContentHover(ref, deps, new AbortController().signal);
  assert.equal(out, null);
  assert.equal(called, 0, '在途已满时不得新发请求');
  release?.();
  await new Promise((r) => setTimeout(r, 0));
});
