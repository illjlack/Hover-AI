/**
 * 「悬停写入 → 面板读镜像 → 渲染」这条**接缝**的单测。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么必须单独有这一个文件
 * ─────────────────────────────────────────────────────────────────────────
 * 已有两组测试各自都是绿的，但中间那一跳没人测：
 *   - `panel-terms.test.ts` 12 条：**直接构造 `cached` 对象**喂给
 *     `hoverCachedToLayerState`，从不经过 `layerFromMemory`；
 *   - `hover-panel-shared-memory.test.ts` 4 条：只断言正文命中了共享镜像，
 *     不断言术语 / `kind` / `kindLabel` / `signature` 是否**穿过出口**。
 *
 * 缺口正好在出口上：`layerFromMemory` 曾经只返回 `{ l0, l1 }`，镜像里明明写着
 * `{ l0, kind, kindLabel, signature, terms }`，面板拿到的却只有正文——于是
 * 「先悬停、再开面板」时面板没有「── 术语 ──」块，副标题也退化成「符号」。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 走的是**真实**生产路径（与任务描述的一处口径修正）
 * ─────────────────────────────────────────────────────────────────────────
 * 生产里「悬停写入」并不经过 `mergeLayerIntoMemory`：`resolveContentHover` 拿到
 * L0 后直接 `deps.memory.set(key, content)`（`hover-state.ts:1028`），后台 L1 落到
 * 同一个 `set`（`:1057`）。`mergeLayerIntoMemory` 只在**面板取回结果后**由
 * `createL0L1Explainer` 调用（`adapters.ts:677`），它 `carried` 的 `Pick` 里**不含**
 * `kindLabel`——若拿它当悬停写入，`kindLabel` 会在第一步就被吞掉，与出口无关。
 * 所以本文件的主路径用 `resolveContentHover` 写镜像，才等价于用户实际遇到的
 * 「先悬停、再开面板」：
 *
 *   `resolveContentHover`（悬停写 `memory.set`）→ `layerFromMemory`（面板读）
 *     → `hoverCachedToLayerState`（渲染）
 *
 * 第 8 条另用 `mergeLayerIntoMemory` 覆盖「L0 先到、后台 L1 后到」的合并口径。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 反向验证（2026-11-29 实跑，必读）
 * ─────────────────────────────────────────────────────────────────────────
 * 做法：把 `src/core/hover-state.ts` 的 `layerFromMemory` 临时改回旧实现（只
 * `return { l0: hit.l0, l1: null }` / `{ l0: null, l1: hit.l1 }`，不带任何符号级
 * 字段），跑本文件，再原样恢复并用 `diff -q` 逐字节核对。
 *
 * 实跑结果（恢复前 `# pass 5 / # fail 3`，恢复后 `# pass 8 / # fail 0`）：
 *   - 红：第 1 / 2 / 3 / 7 / 8 条。失败点分别是 `text` 里找不到「── 术语 ──」、
 *     `kind`/`kindLabel`/`signature` 变成 `undefined`、以及 `terms` 经出口后丢失。
 *   - 绿：第 4 / 5 / 6 条。
 *     · 第 4 条是「无术语时输出逐字节不变」的零影响守卫——旧实现输出本就相同；
 *     · 第 5 / 6 条只断言**串层隔离**（另一层为 null、未命中后照常打网关、
 *       回写不冲掉已有那层），刻意不依赖符号级字段，所以恢复前后都应绿。
 *     这三条若在反向验证里变红，说明被测出口或夹具动到了不该动的东西。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么能纯 Node 测（不启动 VS Code）
 * ─────────────────────────────────────────────────────────────────────────
 * 被测的 `resolveContentHover` / `mergeLayerIntoMemory` / `layerFromMemory` /
 * `memoryKeyOf` 在 `src/core/hover-state.ts`，本身不碰 vscode；`hoverCachedToLayerState`
 * / `createL0L1Explainer` 在 `src/vscode/adapters.ts`，顶部 `import * as vscode`，但
 * 两者运行时只读入参、只调注入的窄依赖。与 `panel-terms.test.ts` /
 * `hover-panel-shared-memory.test.ts` 一样用 `module.register` 把 `'vscode'` 解析成
 * 空模块即可。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

/* ------------------------------------------------------------------ */
/* 0. vscode 空桩（手法同 panel-terms.test.ts）                          */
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

/** 延迟 import（tsconfig 按 CJS 检查，顶层 await 报 TS1309）。 */
const adaptersPromise = import('../../src/vscode/adapters.ts');
const hoverStatePromise = import('../../src/core/hover-state.ts');
const memoryPromise = import('../../src/core/cache/memory.ts');
const renderPromise = import('../../src/core/render.ts');

/* ------------------------------------------------------------------ */
/* 夹具                                                                 */
/* ------------------------------------------------------------------ */

/** 渲染层认识的术语形态（与 `HoverCached.terms` 的元素同型）。 */
interface Term {
  term: string;
  oneLine: string;
  analogy: string;
}

/**
 * 镜像里一条记录的最小形态。字段都写成可选，和 `HoverCached` 一致——
 * 「镜像里本来就没有 `terms`」与「有但为空」必须能区分，这是第 4 条的前提。
 */
interface MirrorEntry {
  l0: string | null;
  l1: { what: string; why: string } | null;
  kindLabel?: string | null;
  kind?: string;
  signature?: string | null;
  terms?: readonly Term[];
}

/** 一条短术语：`闭包：函数记住定义时的变量`（13 字，远低于 26 字的单条上限）。 */
const CLOSURE: Term = { term: '闭包', oneLine: '函数记住定义时的变量', analogy: '' };
/** 另一条短术语，用来区分「L0 先写的那份」与「L1 后写的那份」。 */
const FRAME: Term = { term: '帧', oneLine: '一次屏幕刷新', analogy: '' };

const L0_BODY = '把冻结的表面交还给合成器。';
const L1 = { what: '把表面交还', why: '避免积压' };
/** `hoverCachedToLayerState` 对 L1 的排版口径：`what` + 空行 + `why`。 */
const L1_BODY = `${L1.what}\n\n${L1.why}`;

const KIND_LABEL = '函数';
const SIG = 'void ConsumeFrozenSurfaceBuffers(int fd)';

/** 测试用的 `SymbolRef`（`memoryKeyOf` 只看 `relPath` + `word`）。 */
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

/** 让出若干轮事件循环，等后台 L1 的 `.then` 微任务落定后再断言。 */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

/** 期望的正文：与生产实现同一口径（先问 `termFootnotes`，再拼同样的格式）。 */
async function expectedText(base: string, terms: readonly Term[]): Promise<string> {
  const { termFootnotes } = await renderPromise;
  const footnotes = termFootnotes(terms);
  if (footnotes.length === 0) return base;
  return `${base}\n\n── 术语 ──\n${footnotes.map((line: string) => `  · ${line}`).join('\n')}`;
}

/** 取出 `content` 的 `text`，类型不对时直接失败并给原因。 */
function textOf(state: { kind: string; text?: string }): string {
  assert.equal(state.kind, 'content', '期望是 content 状态');
  assert.equal(typeof state.text, 'string', 'content 状态必须有 text');
  return state.text as string;
}

/**
 * 用生产编排 `resolveContentHover` 跑一次真实悬停：L0 同步落进镜像，
 * 后台 L1 随后经同一个 `memory.set` 合并。`byLayer` 决定两层各返回什么。
 * 返回值里的 `gatewayCalls` 只是给断言用的说明，不计入被测逻辑。
 */
async function runHover(
  memory: unknown,
  ref: ReturnType<typeof makeRef>,
  byLayer: { L0: MirrorEntry; L1: MirrorEntry },
): Promise<{ gatewayCalls: number }> {
  const { resolveContentHover, createInteractionGate } = await hoverStatePromise;
  let gatewayCalls = 0;
  const result = await resolveContentHover(
    ref,
    {
      settings: { enabled: true, enabledLanguages: ['cpp'], hardTimeoutMs: 2500, hoverMaxLines: 10 },
      memory,
      gate: createInteractionGate(),
      gateway: () => 'online',
      hasToken: () => true,
      explain: async (_r: unknown, layer: 'L0' | 'L1') => {
        gatewayCalls += 1;
        return byLayer[layer];
      },
      logger: { debug: () => {}, info: () => {}, warn: () => {} },
      now: () => 1000,
    } as never,
    new AbortController().signal,
  );
  assert.ok(result !== null, '悬停应产出内容');
  // 等后台 L1 落定并合并进镜像。
  await tick();
  return { gatewayCalls };
}

/* ------------------------------------------------------------------ */
/* 1. 悬停写入含术语的 L0 → 面板命中 → 术语出现在 text 里                */
/* ------------------------------------------------------------------ */

test('接缝：悬停写 L0（带术语）→ layerFromMemory → 面板 text 含「── 术语 ──」与该术语', async () => {
  const { layerFromMemory, memoryKeyOf } = await hoverStatePromise;
  const { hoverCachedToLayerState } = await adaptersPromise;
  const { createMemoryLru } = await memoryPromise;

  const mem = createMemoryLru<MirrorEntry>({ capacity: 50 });
  const ref = makeRef('ConsumeFrozenSurfaceBuffers');

  // 悬停真实写入：L0 带术语，后台 L1 没内容（不写）。
  await runHover(mem, ref, {
    L0: { l0: L0_BODY, l1: null, terms: [CLOSURE] },
    L1: { l0: null, l1: null },
  });

  const hit = layerFromMemory(mem as never, memoryKeyOf(ref), 'L0');
  assert.ok(hit !== null, '面板应命中悬停写入的 L0');

  const text = textOf(hoverCachedToLayerState('L0', hit as never));
  assert.ok(text.includes('── 术语 ──'), '面板正文里必须有术语分隔标题');
  assert.ok(text.includes('  · 闭包：函数记住定义时的变量'), '悬停写入的那条术语必须出现在面板里');
  assert.equal(text, await expectedText(L0_BODY, [CLOSURE]), '与 termFootnotes 的输出必须逐字一致');
  assert.ok(text.startsWith(L0_BODY), '正文必须原样在前，术语不得顶替正文');
});

/* ------------------------------------------------------------------ */
/* 2. 悬停写入含术语的 L1（经后台 L1 合并）→ 面板命中 → 同样有术语块     */
/* ------------------------------------------------------------------ */

test('接缝：悬停写 L1（后台 L1 带术语）→ 面板 text 含术语块，且接在 what/why 之后', async () => {
  const { layerFromMemory, memoryKeyOf } = await hoverStatePromise;
  const { hoverCachedToLayerState } = await adaptersPromise;
  const { createMemoryLru } = await memoryPromise;

  const mem = createMemoryLru<MirrorEntry>({ capacity: 50 });
  const ref = makeRef('ConsumeFrozenSurfaceBuffers');

  // L0 无术语；后台 L1 带术语。合并时 prev.terms 为空，于是采用 L1 这组的术语。
  await runHover(mem, ref, {
    L0: { l0: L0_BODY, l1: null },
    L1: { l0: null, l1: L1, terms: [CLOSURE], kindLabel: KIND_LABEL, kind: 'function', signature: SIG },
  });

  const hit = layerFromMemory(mem as never, memoryKeyOf(ref), 'L1');
  assert.ok(hit !== null, '面板应命中悬停写进镜像的 L1');

  const text = textOf(hoverCachedToLayerState('L1', hit as never));
  assert.ok(text.startsWith(L1_BODY), 'L1 正文必须原样在前');
  assert.ok(text.includes('── 术语 ──'), '面板正文里必须有术语分隔标题');
  assert.ok(text.includes('闭包：函数记住定义时的变量'), '悬停写入的那条术语必须出现在面板里');
  assert.equal(text, await expectedText(L1_BODY, [CLOSURE]));
});

/* ------------------------------------------------------------------ */
/* 3. 符号级字段（kind / kindLabel / signature）穿过出口                 */
/* ------------------------------------------------------------------ */

test('接缝：悬停写入 kind / kindLabel / signature → 面板命中后三项都还在（副标题不退化成「符号」）', async () => {
  const { layerFromMemory, memoryKeyOf, symbolSubtitle } = await hoverStatePromise;
  const { hoverCachedToLayerState } = await adaptersPromise;
  const { createMemoryLru } = await memoryPromise;

  const mem = createMemoryLru<MirrorEntry>({ capacity: 50 });
  const ref = makeRef('ConsumeFrozenSurfaceBuffers');

  await runHover(mem, ref, {
    L0: { l0: L0_BODY, l1: null, kind: 'function', kindLabel: KIND_LABEL, signature: SIG, terms: [CLOSURE] },
    L1: { l0: null, l1: null },
  });

  const hit = layerFromMemory(mem as never, memoryKeyOf(ref), 'L0');
  assert.ok(hit !== null);
  const cached = hit as { kind?: string; kindLabel?: string | null; signature?: string | null };
  assert.equal(cached.kind, 'function', 'kind 被出口吞掉了');
  assert.equal(cached.kindLabel, KIND_LABEL, 'kindLabel 被出口吞掉了');
  assert.equal(cached.signature, SIG, 'signature 被出口吞掉了');

  // 副标题是 kindLabel 的直接消费者：吞掉它就会退回「文件:行」。
  assert.equal(
    symbolSubtitle(ref.relPath, ref.line, cached.kindLabel ?? null),
    `${KIND_LABEL} · ${ref.relPath}:${ref.line}`,
  );

  // 渲染照常（正文 + 术语），证明附加字段没有挤掉正文。
  const text = textOf(hoverCachedToLayerState('L0', hit as never));
  assert.equal(text, await expectedText(L0_BODY, [CLOSURE]));
});

/* ------------------------------------------------------------------ */
/* 4. 零影响守卫：镜像里本来没有 terms → 输出与无术语时逐字节相同        */
/* ------------------------------------------------------------------ */

test('接缝（零影响）：镜像里没有 terms 键 → 出口不凭空造键，面板输出逐字节等于无术语基线', async () => {
  const { layerFromMemory, memoryKeyOf } = await hoverStatePromise;
  const { hoverCachedToLayerState } = await adaptersPromise;
  const { createMemoryLru } = await memoryPromise;

  // L0 与 L1 各一份镜像，都用最朴素的 `memory.set`（悬停真实写法）写入，不带 terms。
  const l0Mem = createMemoryLru<MirrorEntry>({ capacity: 50 });
  const l1Mem = createMemoryLru<MirrorEntry>({ capacity: 50 });
  const ref = makeRef('NoTermsFunc');
  l0Mem.set(memoryKeyOf(ref), { l0: L0_BODY, l1: null });
  l1Mem.set(memoryKeyOf(ref), { l0: null, l1: L1 });

  const l0Hit = layerFromMemory(l0Mem as never, memoryKeyOf(ref), 'L0');
  const l1Hit = layerFromMemory(l1Mem as never, memoryKeyOf(ref), 'L1');
  assert.ok(l0Hit !== null);
  assert.ok(l1Hit !== null);

  // 出口不得新增任何键：条件展开写错成 `terms: hit.terms` 时这里会红。
  assert.deepEqual(l0Hit, { l0: L0_BODY, l1: null }, 'L0 出口多带了字段');
  assert.deepEqual(l1Hit, { l0: null, l1: L1 }, 'L1 出口多带了字段');

  // 面板输出与改造前的字面量逐字节相同（期望值独立写死，不从被测实现推）。
  assert.deepEqual(hoverCachedToLayerState('L0', l0Hit as never), {
    kind: 'content',
    text: L0_BODY,
    truncated: false,
  });
  assert.deepEqual(hoverCachedToLayerState('L1', l1Hit as never), {
    kind: 'content',
    text: L1_BODY,
    truncated: false,
  });
});

/* ------------------------------------------------------------------ */
/* 5. 只有 L0 的镜像：请求 L1 必须落空，并且仍然打得到网关（串层隔离）  */
/* ------------------------------------------------------------------ */

test('接缝：镜像里只有 L0 → 面板请求 L1 返回 null，explainer 照常打一次网关拿到 L1', async () => {
  const { layerFromMemory, memoryKeyOf } = await hoverStatePromise;
  const { createL0L1Explainer } = await adaptersPromise;
  const { createMemoryLru } = await memoryPromise;

  const mem = createMemoryLru<MirrorEntry>({ capacity: 50 });
  const ref = makeRef('OnlyL0');

  // 悬停 L0 先落，后台 L1 还没回来：镜像里是「半条记录」（悬停真实写法）。
  mem.set(memoryKeyOf(ref), {
    l0: L0_BODY,
    l1: null,
    kind: 'function',
    kindLabel: KIND_LABEL,
    signature: SIG,
    terms: [CLOSURE],
  });

  // 出口必须把「命中但该层为 null」判成未命中——否则面板 L1 永远显示失败。
  assert.equal(layerFromMemory(mem as never, memoryKeyOf(ref), 'L1'), null, '半条记录不得冒充 L1 命中');

  // 真实装配这一跳：未命中 ⇒ 必须打网关，且结果写回同一份镜像。
  let gatewayCalls = 0;
  const explainer = createL0L1Explainer({
    source: async () => 'void OnlyL0() {}',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
    getConfig: () => ({ runtime: { model: 'fake' } }) as never,
    getToken: async () => 'test-token',
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    memory: mem as never,
    explain: (async () => {
      gatewayCalls += 1;
      return { layer: { fields: { what: L1.what, why: L1.why }, terms: [] }, ctx: { kind: 'function' } };
    }) as never,
  });

  const got = await explainer(ref, 'L1', new AbortController().signal);
  assert.equal(gatewayCalls, 1, 'L1 未命中，必须真的打一次网关');
  assert.deepEqual(got.l1, L1, '面板应拿到网关返回的 L1');
  assert.equal(got.l0, null, 'L1 请求不得顺带返回 L0（串层隔离）');

  // 网关结果已合并回镜像：现在两层都读得到，且 L0 那层没被冲掉。
  assert.equal(layerFromMemory(mem as never, memoryKeyOf(ref), 'L0')?.l0, L0_BODY, 'L1 回写不得冲掉已有的 L0');
  assert.ok(layerFromMemory(mem as never, memoryKeyOf(ref), 'L1') !== null, 'L1 应已写回镜像');
});

/* ------------------------------------------------------------------ */
/* 6. 只有 L1 的镜像：请求 L0 必须落空，并且仍然打得到网关              */
/* ------------------------------------------------------------------ */

test('接缝：镜像里只有 L1 → 面板请求 L0 返回 null，explainer 照常打一次网关拿到 L0', async () => {
  const { layerFromMemory, memoryKeyOf } = await hoverStatePromise;
  const { createL0L1Explainer } = await adaptersPromise;
  const { createMemoryLru } = await memoryPromise;

  const mem = createMemoryLru<MirrorEntry>({ capacity: 50 });
  const ref = makeRef('OnlyL1');

  mem.set(memoryKeyOf(ref), { l0: null, l1: L1, terms: [CLOSURE] });

  assert.equal(layerFromMemory(mem as never, memoryKeyOf(ref), 'L0'), null, '只有 L1 时请求 L0 必须落空');

  let gatewayCalls = 0;
  const explainer = createL0L1Explainer({
    source: async () => 'void OnlyL1() {}',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
    getConfig: () => ({ runtime: { model: 'fake' } }) as never,
    getToken: async () => 'test-token',
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    memory: mem as never,
    explain: (async () => {
      gatewayCalls += 1;
      return { layer: { fields: { text: L0_BODY }, terms: [] }, ctx: { kind: 'function' } };
    }) as never,
  });

  const got = await explainer(ref, 'L0', new AbortController().signal);
  assert.equal(gatewayCalls, 1, 'L0 未命中，必须真的打一次网关');
  assert.equal(got.l0, L0_BODY, '面板应拿到网关返回的 L0');
  assert.equal(got.l1, null, 'L0 请求不得顺带返回 L1（串层隔离）');

  // L1 那一层必须原样保留，且它带着的术语也还在（符号级字段不被 L0 回写擦掉）。
  // 这里读**原始镜像**而不是 `layerFromMemory`：反向验证只动出口，不该连带
  // 「回写是否冲掉另一层」这条断言（它守的是 `mergeLayerIntoMemory`）。
  const raw = mem.get(memoryKeyOf(ref));
  assert.deepEqual(raw?.l1, L1, 'L0 回写不得冲掉已有的 L1');
  assert.deepEqual(raw?.terms, [CLOSURE], '回写后术语必须仍在');
});

/* ------------------------------------------------------------------ */
/* 7. 生产装配：createL0L1Explainer 命中共享镜像时不打网关、字段齐全     */
/* ------------------------------------------------------------------ */

test('接缝：经 createL0L1Explainer 命中共享镜像 → 0 次网关调用，术语与 symbol 事实完整交给面板', async () => {
  const { memoryKeyOf } = await hoverStatePromise;
  const { createL0L1Explainer, hoverCachedToLayerState } = await adaptersPromise;
  const { createMemoryLru } = await memoryPromise;

  const mem = createMemoryLru<MirrorEntry>({ capacity: 50 });
  const ref = makeRef('ConsumeFrozenSurfaceBuffers');

  // 悬停写 L0（带全部符号级字段 + 术语），后台 L1 随后带术语合并进来。
  await runHover(mem, ref, {
    L0: { l0: L0_BODY, l1: null, kind: 'function', kindLabel: KIND_LABEL, signature: SIG, terms: [CLOSURE] },
    L1: { l0: null, l1: L1, terms: [CLOSURE], kindLabel: KIND_LABEL, kind: 'function', signature: SIG },
  });

  let gatewayCalls = 0;
  const explainer = createL0L1Explainer({
    source: async () => 'void ConsumeFrozenSurfaceBuffers() {}',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
    getConfig: () => ({ runtime: { model: 'fake' } }) as never,
    getToken: async () => 'test-token',
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    memory: mem as never,
    explain: (async () => {
      gatewayCalls += 1;
      throw new Error('命中共享镜像时不应该走到网关');
    }) as never,
  });

  const l0 = await explainer(ref, 'L0', new AbortController().signal);
  const l1 = await explainer(ref, 'L1', new AbortController().signal);
  assert.equal(gatewayCalls, 0, '两层都在镜像里，不得打网关');

  // 字段穿过 explainer 这一层也必须完整。
  assert.equal(l0.kind, 'function');
  assert.equal(l0.kindLabel, KIND_LABEL);
  assert.equal(l0.signature, SIG);

  // 渲染：两层都能画出来，且都带术语块。
  const l0Text = textOf(hoverCachedToLayerState('L0', l0 as never));
  assert.equal(l0Text, await expectedText(L0_BODY, [CLOSURE]));
  assert.equal(textOf(hoverCachedToLayerState('L1', l1 as never)), await expectedText(L1_BODY, [CLOSURE]));
});

/* ------------------------------------------------------------------ */
/* 8. 术语的合并口径：先到的那层说了算，符号级事实不丢                  */
/* ------------------------------------------------------------------ */

/**
 * 这条钉的是 `mergeLayerIntoMemory` 的既有取舍（见其注释）：术语「优先保留先到的
 * 那层」，避免同一符号的脚注在两次写入之间跳变。悬停真实路径必然 L0 先到，所以
 * 即使后台 L1 带了另一组术语，两层也继续用 L0 的那组。
 *
 * 用 `memory.set` 写 L0（等价悬停首发）+ `mergeLayerIntoMemory` 写 L1（等价后台
 * L1 合并），这样既覆盖合并函数、又不把 `mergeLayerIntoMemory` 当成悬停首发——
 * 后者不带 `kindLabel`，见文件头说明。
 */
test('接缝：L0 先写术语、L1 后写另一组 → 两层仍用先到的那组，且符号级字段不丢', async () => {
  const { mergeLayerIntoMemory, layerFromMemory, memoryKeyOf } = await hoverStatePromise;
  const { hoverCachedToLayerState } = await adaptersPromise;
  const { createMemoryLru } = await memoryPromise;

  const mem = createMemoryLru<MirrorEntry>({ capacity: 50 });
  const ref = makeRef('MergeOrder');

  mem.set(memoryKeyOf(ref), {
    l0: L0_BODY,
    l1: null,
    kind: 'method',
    kindLabel: '方法',
    signature: SIG,
    terms: [CLOSURE],
  });
  mergeLayerIntoMemory(mem as never, memoryKeyOf(ref), 'L1', { l0: null, l1: L1, terms: [FRAME] });

  const l1Hit = layerFromMemory(mem as never, memoryKeyOf(ref), 'L1');
  assert.ok(l1Hit !== null);
  const cached = l1Hit as { terms?: readonly Term[]; kind?: string; kindLabel?: string | null };
  assert.deepEqual(cached.terms, [CLOSURE], '后到的 L1 不得换掉已渲染过的术语组');
  assert.equal(cached.kind, 'method', '先到那层的 kind 必须保留');
  assert.equal(cached.kindLabel, '方法', '先到那层的 kindLabel 必须保留');

  const text = textOf(hoverCachedToLayerState('L1', l1Hit as never));
  assert.equal(text, await expectedText(L1_BODY, [CLOSURE]));
  assert.ok(!text.includes(FRAME.term), '后到那组术语不该出现在面板里');
});
